/**
 * Every tool, exercised against a REAL git repository built in a temp
 * directory per test.
 *
 * A mocked git would prove nothing: the thing most likely to be wrong in this
 * package is which flags it passes and how it reads what comes back, and only
 * the real binary can answer that. Author and committer dates are pinned
 * through the environment so assertions on log and blame output are stable.
 *
 * The temp directory doubles as the workspace root — the tools resolve every
 * caller-supplied path against `process.cwd()` — which is also what lets the
 * containment tests point a tool at somewhere it must refuse to go.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { runToEnd } from "@crewhaus/tool-safety/run-to-end";
import {
  MAX_OUTPUT_CHARS,
  credentialExcludes,
  failure,
  openRepo,
  runGit,
  skippedPatchPaths,
  unquoteGitPath,
} from "./git-run";
import {
  GIT_TOOLS,
  gitAdd,
  gitApplyPatch,
  gitBlame,
  gitBranchCreate,
  gitBranchDelete,
  gitBranchList,
  gitCherryPick,
  gitCommit,
  gitConflicts,
  gitDiff,
  gitFileHistory,
  gitLog,
  gitMergeBase,
  gitRemoteList,
  gitResetPaths,
  gitRevParse,
  gitShow,
  gitStashList,
  gitStashPop,
  gitStashPush,
  gitStatus,
  gitSwitch,
  gitTagCreate,
  gitTagList,
  gitWorktreeAdd,
  gitWorktreeList,
  gitWorktreeRemove,
} from "./index";
import { type PatchLinks, type PatchLinksOptions, patchLinks } from "./patch-links";
import {
  PatchTrial,
  Turns,
  linkNamed,
  nameBelowName,
  nameBeyondLink,
  onTheWayTo,
} from "./patch-trial";

const D1 = "2026-01-02T03:04:05+00:00";
const D2 = "2026-01-03T04:05:06+00:00";
const D3 = "2026-01-04T05:06:07+00:00";

type Ran = { code: number; stdout: string; stderr: string };

/**
 * `git commit` and some others start maintenance in the background, which goes on writing into the
 * repository after they have ended. Tests here compare every file of a repository, so a fixture's
 * git starts none. The tools do not get this setting.
 */
const NO_BACKGROUND_MAINTENANCE = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

/** Drive the real binary directly, for building fixtures and for cross-checks. */
function git(args: string[], cwd: string, env: Record<string, string> = {}): Ran {
  const ran = runToEnd({
    cmd: ["git", ...args],
    cwd,
    env: { ...process.env, ...NO_BACKGROUND_MAINTENANCE, ...env },
    timeoutMs: Number.POSITIVE_INFINITY,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  if (ran.exitCode === null || ran.truncated) {
    throw new Error(`git ${args.join(" ")}: ${ran.spawnError ?? ran.signal ?? "too long"}`);
  }
  return { code: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr };
}

/**
 * The identity every fixture commit is made under. The suite points git's
 * global and system config at /dev/null, so a repository made with a bare
 * `git init` has no user.name/user.email, and git then guesses one from the
 * host. macOS hostnames (`name.local`) pass its check; a CI runner's does not
 * ("unable to auto-detect email address"), so the commit failed there and
 * the test went on against a repository with no commits.
 */
const FIXTURE_IDENTITY = {
  GIT_AUTHOR_NAME: "A U Thor",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "A U Thor",
  GIT_COMMITTER_EMAIL: "author@example.com",
};

function commitAll(dir: string, message: string, date: string): void {
  git(["add", "-A"], dir);
  const committed = git(["commit", "-m", message], dir, {
    ...FIXTURE_IDENTITY,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  // A fixture that silently failed to commit is not the repository the test
  // describes: say so here, not as a confusing failure further down.
  if (committed.code !== 0) {
    throw new Error(`fixture commit in ${dir} failed: ${committed.stderr.trim()}`);
  }
}

function initRepo(dir: string): void {
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "A U Thor"], dir);
  git(["config", "user.email", "author@example.com"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(join(dir, "src/app.ts"), "export const a = 1;\n");
  commitAll(dir, "initial commit\n\nbody line one\nbody line two", D1);
  writeFileSync(join(dir, "README.md"), "hello\nworld\n");
  commitAll(dir, "second commit", D2);
}

let workspace: string;
let repo: string;

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
let originalCwd: string;
let savedGlobal: string | undefined;
let savedSystem: string | undefined;

/** Call a tool against the fixture repo and parse its JSON, or keep the string. */
// biome-ignore lint/suspicious/noExplicitAny: assertions read the parsed JSON shape directly.
async function call(tool: RegisteredTool, input: Record<string, unknown> = {}): Promise<any> {
  const out = await tool.execute({ cwd: "repo", ...input });
  if (typeof out !== "string") throw new Error(`${tool.name} returned non-string content`);
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

beforeAll(() => {
  originalCwd = process.cwd();
  savedGlobal = process.env["GIT_CONFIG_GLOBAL"];
  savedSystem = process.env["GIT_CONFIG_SYSTEM"];
  // Isolate every git run — the fixtures' and the tools' — from whatever the
  // machine has in ~/.gitconfig, so these tests behave the same everywhere.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_SYSTEM"] = "/dev/null";
});

afterAll(() => {
  if (savedGlobal === undefined) Reflect.deleteProperty(process.env, "GIT_CONFIG_GLOBAL");
  else process.env["GIT_CONFIG_GLOBAL"] = savedGlobal;
  if (savedSystem === undefined) Reflect.deleteProperty(process.env, "GIT_CONFIG_SYSTEM");
  else process.env["GIT_CONFIG_SYSTEM"] = savedSystem;
});

beforeEach(() => {
  // realpath, because macOS hands out /var/... temp paths that are really
  // /private/var/... — the containment check resolves them and the assertions
  // below compare against the resolved form.
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-git-")));
  process.chdir(workspace);
  repo = join(workspace, "repo");
  mkdirSync(repo);
  mkdirSync(join(workspace, "plain"));
  initRepo(repo);
  // It starts git eight times.
}, 20_000);

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
}, 20_000);

// ---------------------------------------------------------------------------

test("a fixture's git leaves nothing running in the background", () => {
  const trace = join(workspace, "trace.log");
  git(["commit", "-q", "--allow-empty", "-m", "traced"], repo, {
    ...FIXTURE_IDENTITY,
    GIT_TRACE: trace,
  });
  const traced = readFileSync(trace, "utf8");
  expect(traced).toContain("built-in: git commit");
  expect(traced).not.toMatch(/\b(maintenance run|gc) --auto\b/);
});

describe("package-wide contract", () => {
  const READ_TOOLS = new Set([
    "GitStatus",
    "GitDiff",
    "GitLog",
    "GitShow",
    "GitBlame",
    "GitBranchList",
    "GitTagList",
    "GitRemoteList",
    "GitMergeBase",
    "GitRevParse",
    "GitFileHistory",
    "GitStashList",
    "GitConflicts",
    "GitWorktreeList",
  ]);

  test("GIT_TOOLS holds every exported tool, with unique names", () => {
    expect(GIT_TOOLS.length).toBe(27);
    const names = GIT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("every name is PascalCase and prefixed Git", () => {
    for (const t of GIT_TOOLS) expect(t.name).toMatch(/^Git[A-Z][A-Za-z0-9]*$/);
  });

  test("every description explains what it is for in its second sentence", () => {
    for (const t of GIT_TOOLS) {
      expect(t.description.length).toBeGreaterThan(40);
      const second = t.description.split(". ")[1] ?? "";
      expect({ name: t.name, startsWithUse: second.startsWith("Use ") }).toEqual({
        name: t.name,
        startsWithUse: true,
      });
    }
  });

  test("every tool declares the process boundary it crosses", () => {
    for (const t of GIT_TOOLS) {
      expect({ name: t.name, scope: t.scope, io: t.ioCapability }).toEqual({
        name: t.name,
        scope: "external",
        io: "process",
      });
    }
  });

  test("read tools are read-only, non-destructive and concurrency-safe", () => {
    for (const t of GIT_TOOLS.filter((x) => READ_TOOLS.has(x.name))) {
      expect({
        name: t.name,
        readOnly: t.readOnly,
        destructive: t.destructive,
        safe: t.concurrencySafe,
      }).toEqual({ name: t.name, readOnly: true, destructive: false, safe: true });
    }
  });

  test("write tools are destructive and never concurrency-safe", () => {
    for (const t of GIT_TOOLS.filter((x) => !READ_TOOLS.has(x.name))) {
      expect({
        name: t.name,
        readOnly: t.readOnly,
        destructive: t.destructive,
        safe: t.concurrencySafe,
      }).toEqual({ name: t.name, readOnly: false, destructive: true, safe: false });
    }
  });

  test("nothing here runs untrusted code, so nothing requires a sandbox", () => {
    for (const t of GIT_TOOLS) {
      expect({ name: t.name, sandbox: t.requiresSandbox }).toEqual({
        name: t.name,
        sandbox: false,
      });
    }
  });

  test("every schema rejects a wholly wrong input shape", () => {
    for (const t of GIT_TOOLS) {
      expect({ name: t.name, ok: t.inputSchema.safeParse(42).success }).toEqual({
        name: t.name,
        ok: false,
      });
    }
  });

  test("no tool exposes a way to reach a remote", () => {
    for (const t of GIT_TOOLS) {
      expect({ name: t.name, remote: /GitPush|GitPull|GitFetch|GitClone/.test(t.name) }).toEqual({
        name: t.name,
        remote: false,
      });
    }
  });
});

// ---------------------------------------------------------------------------

describe("containment", () => {
  test("a cwd outside the workspace root is refused", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-git-outside-")));
    try {
      initRepo(outside);
      const out = await gitStatus.execute({ cwd: outside });
      expect(String(out)).toContain("outside the workspace root");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a cwd of .. is refused before git ever runs", async () => {
    const out = await gitStatus.execute({ cwd: ".." });
    expect(String(out)).toContain("outside the workspace root");
  });

  test("an in-root symlink pointing outside is refused, not followed", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-git-link-")));
    try {
      initRepo(outside);
      Bun.spawnSync(["ln", "-s", outside, join(workspace, "link")]);
      const out = await gitStatus.execute({ cwd: "link" });
      expect(String(out)).toContain("outside the workspace root");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a pathspec containing .. is refused", async () => {
    const out = await gitDiff.execute({ cwd: "repo", paths: ["../plain"] });
    expect(String(out)).toContain("refused the path filter");
  });

  test("an absolute pathspec is refused", async () => {
    const out = await gitAdd.execute({ cwd: "repo", paths: ["/etc/passwd"] });
    expect(String(out)).toContain("refused the path filter");
  });

  test("git pathspec magic that would escape to the repo top is refused", async () => {
    const out = await gitLog.execute({ cwd: "repo", paths: [":/"] });
    expect(String(out)).toContain("refused the path filter");
  });

  test("a worktree cannot be created outside the workspace root", async () => {
    const out = await gitWorktreeAdd.execute({ cwd: "repo", path: "../escape-wt" });
    expect(String(out)).toContain("outside the workspace root");
  });
});

/**
 * C071: containing the `cwd` is not containing the repository. git works on
 * the repository it DISCOVERS from the cwd — an enclosing checkout, the one a
 * planted `.git` file names, or one whose history a `.git` directory borrows
 * from outside — so each test builds that layout, proves the tool is refused,
 * and asserts the outside repository was neither read nor changed. The
 * controls prove the layouts git builds itself (a linked worktree, a
 * submodule) still open when the workspace is one.
 */
describe("containment of the repository git discovers", () => {
  const extra: string[] = [];
  /** A fresh real temp dir outside the fixture workspace, removed after the test. */
  const outsideDir = (tag: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `crewhaus-tool-git-${tag}-`)));
    extra.push(dir);
    return dir;
  };
  afterEach(() => {
    process.chdir(originalCwd);
    for (const dir of extra.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A repository with a committed file outside the workspace. */
  function victimRepo(tag: string): string {
    const victim = outsideDir(tag);
    initRepo(victim);
    writeFileSync(join(victim, "creds.txt"), "victim-secret\n");
    commitAll(victim, "victim commit", D3);
    return victim;
  }

  const REFUSED = "outside the workspace";

  test("a workspace nested in a larger repository: reads and writes are refused, the enclosing checkout untouched", async () => {
    const parent = outsideDir("parent");
    initRepo(parent);
    writeFileSync(join(parent, "outside.txt"), "main\n");
    commitAll(parent, "outside file", D3);
    git(["branch", "other"], parent);
    git(["switch", "-q", "other"], parent);
    writeFileSync(join(parent, "outside.txt"), "other\n");
    commitAll(parent, "other side", D3);
    git(["switch", "-q", "main"], parent);
    mkdirSync(join(parent, "harness"));
    writeFileSync(join(parent, "outside.txt"), "user edit\n");
    process.chdir(join(parent, "harness"));

    const cases: Array<[RegisteredTool, Record<string, unknown>]> = [
      [gitStatus, {}],
      [gitDiff, { mode: "patch" }],
      [gitLog, {}],
      [gitShow, { ref: "HEAD", path: "outside.txt" }],
      [gitStashPush, { message: "x" }],
      [gitSwitch, { branch: "other" }],
    ];
    for (const [tool, input] of cases) {
      const out = String(await tool.execute({ cwd: ".", ...input }));
      expect({
        name: tool.name,
        refused: out.includes(REFUSED),
        leaked: out.includes("user edit"),
      }).toEqual({
        name: tool.name,
        refused: true,
        leaked: false,
      });
    }
    // The remedy is one a harness that runs from its own directory can follow.
    const said = String(await gitStatus.execute({ cwd: "." }));
    expect(said).toContain("the directory the harness runs from");
    expect(said).not.toContain("run the harness from the repository's top level");
    expect(readFileSync(join(parent, "outside.txt"), "utf8")).toBe("user edit\n");
    expect(git(["stash", "list"], parent).stdout).toBe("");
    expect(git(["branch", "--show-current"], parent).stdout.trim()).toBe("main");
    // Slow by construction: about 30 git processes, one after another, take
    // most of a second here and on a loaded CI runner, too close to bun's
    // default of 5 s.
  }, 20_000);

  test("a planted .git file naming another repository is refused for reads and writes", async () => {
    const victim = victimRepo("victim");
    mkdirSync(join(workspace, "sub"));
    writeFileSync(join(workspace, "sub", ".git"), `gitdir: ${victim}/.git\n`);
    // Plain git follows the file: that is the door.
    expect(git(["show", "HEAD:creds.txt"], join(workspace, "sub")).stdout).toContain(
      "victim-secret",
    );

    const shown = String(await gitShow.execute({ cwd: "sub", ref: "HEAD", path: "creds.txt" }));
    expect(shown).toContain(REFUSED);
    expect(shown).not.toContain("victim-secret");
    // The refusal names the caller's cwd, never where the file led.
    expect(shown).not.toContain(victim);
    const created = String(await gitBranchCreate.execute({ cwd: "sub", name: "planted-ref" }));
    expect(created).toContain(REFUSED);
    expect(existsSync(join(victim, ".git", "refs", "heads", "planted-ref"))).toBe(false);
    // Slow by construction: about 25 git processes, one after another (1.1 s on CI).
  }, 20_000);

  test("a planted .git directory whose core.worktree points outside is refused", async () => {
    const target = outsideDir("wt-target");
    writeFileSync(join(target, "notes.txt"), "keep me\n");
    mkdirSync(join(workspace, "sub2"));
    git(["init", "-q", "-b", "main"], join(workspace, "sub2"));
    git(["config", "core.worktree", target], join(workspace, "sub2"));
    expect(git(["status", "--porcelain"], join(workspace, "sub2")).stdout).toContain("notes.txt");

    const status = String(await gitStatus.execute({ cwd: "sub2" }));
    expect(status).toContain(REFUSED);
    expect(status).not.toContain("notes.txt");
    const added = String(await gitAdd.execute({ cwd: "sub2", paths: ["notes.txt"] }));
    expect(added).toContain(REFUSED);
    const stashed = String(await gitStashPush.execute({ cwd: "sub2", includeUntracked: true }));
    expect(stashed).toContain(REFUSED);
    expect(readFileSync(join(target, "notes.txt"), "utf8")).toBe("keep me\n");
  });

  test("a .git directory that takes its history from outside is refused: commondir, a linked objects dir, alternates", async () => {
    const victim = victimRepo("history");
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();

    // (a) a hand-made worktree git dir whose `commondir` names the victim's.
    const a = join(workspace, "redirect", ".git");
    mkdirSync(a, { recursive: true });
    writeFileSync(join(a, "commondir"), `${victim}/.git\n`);
    writeFileSync(join(a, "gitdir"), `${a}\n`);
    writeFileSync(join(a, "HEAD"), "ref: refs/heads/main\n");
    // (b) the workspace's own .git with the victim's objects and refs linked in.
    const b = join(workspace, "linked");
    mkdirSync(b);
    git(["init", "-q", "-b", "main"], b);
    rmSync(join(b, ".git", "objects"), { recursive: true, force: true });
    rmSync(join(b, ".git", "refs"), { recursive: true, force: true });
    symlinkSync(join(victim, ".git", "objects"), join(b, ".git", "objects"));
    symlinkSync(join(victim, ".git", "refs"), join(b, ".git", "refs"));
    // (c) a clone that borrows the victim's object store.
    git(["clone", "-q", "--shared", victim, join(workspace, "shared")], workspace);

    for (const dir of ["redirect", "linked", "shared"]) {
      // Plain git reads the victim's history in every one of them.
      expect({
        dir,
        plain: git(["log", "-1", "--format=%H"], join(workspace, dir)).stdout.trim(),
      }).toEqual({
        dir,
        plain: victimHead,
      });
      const out = String(await gitLog.execute({ cwd: dir }));
      expect({ dir, refused: out.includes(REFUSED), leaked: out.includes(victimHead) }).toEqual({
        dir,
        refused: true,
        leaked: false,
      });
    }
    // Slow by construction: about 25 git processes, one after another (1.1 s on CI).
  }, 20_000);

  test("chained alternates are followed: an in-workspace alternate whose own alternates name the victim is refused", async () => {
    // C071 bypass: the first `info/alternates` names an in-workspace object
    // dir (which passes a first-level check), and THAT dir's own alternates
    // name the victim's store. git follows the chain; the check must too.
    const victim = victimRepo("chain");
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();
    const mid = join(workspace, "mid");
    mkdirSync(join(mid, "info"), { recursive: true });
    writeFileSync(join(mid, "info", "alternates"), `${join(victim, ".git", "objects")}\n`);
    const c = join(workspace, "c");
    mkdirSync(c);
    git(["init", "-q", "-b", "main"], c);
    writeFileSync(join(c, ".git", "objects", "info", "alternates"), `${mid}\n`);
    // Plain git reads the victim's committed file through the chain.
    expect(git(["show", `${victimHead}:creds.txt`], c).stdout).toContain("victim-secret");

    const shown = String(await gitShow.execute({ cwd: "c", ref: victimHead, path: "creds.txt" }));
    expect(shown).toContain("borrows from a repository outside the workspace");
    // The refusal names the file that actually holds the outward entry —
    // mid/info/alternates — not the repository's own objects/info/alternates,
    // which in this layout names only the in-workspace `mid`.
    expect(shown).toContain("mid/info/alternates");
    expect(shown).not.toContain("(objects/info/alternates)");
    expect(shown).not.toContain("victim-secret");
    expect(shown).not.toContain(victim);
  });

  test("a chain of in-workspace alternates that never leaves the workspace still opens", async () => {
    // The recursion refuses only a store that leads OUT: a legitimate chain
    // of in-workspace alternates (a shared object cache linked twice) opens.
    const cache = join(workspace, "cache");
    mkdirSync(cache);
    git(["init", "-q", "-b", "main", "--bare"], cache);
    const mid = join(workspace, "mid2");
    mkdirSync(join(mid, "info"), { recursive: true });
    writeFileSync(join(mid, "info", "alternates"), `${join(cache, "objects")}\n`);
    const c = join(workspace, "c2");
    mkdirSync(c);
    git(["init", "-q", "-b", "main"], c);
    writeFileSync(join(c, ".git", "objects", "info", "alternates"), `${mid}\n`);
    writeFileSync(join(c, "f.txt"), "in-workspace\n");
    commitAll(c, "c commit", D3);
    const out = JSON.parse(String(await gitLog.execute({ cwd: "c2" })));
    expect(out.commits[0].subject).toBe("c commit");
  });

  test("a link deep under refs/ or objects/pack/ is refused, not only one at depth one", async () => {
    // C071 bypass: linkLeadingOut scanned <gitdir>/<sub>/<name> only, so a
    // link at refs/remotes/v (depth 3) or objects/pack/<file> (depth 3) went
    // unseen while git read the victim's refs and packs through it.
    const victim = victimRepo("deep");
    git(["gc", "-q"], victim);
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();

    // (a) a directory link deep under refs/: refs/remotes/v -> victim heads.
    const refsRepo = join(workspace, "refs-repo");
    mkdirSync(refsRepo);
    git(["init", "-q", "-b", "main"], refsRepo);
    mkdirSync(join(refsRepo, ".git", "refs", "remotes"), { recursive: true });
    symlinkSync(
      join(victim, ".git", "refs", "heads"),
      join(refsRepo, ".git", "refs", "remotes", "v"),
    );
    const bySha = String(await gitShow.execute({ cwd: "refs-repo", ref: victimHead }));
    expect(bySha).toContain("holds a link (refs/remotes/v)");
    expect(bySha).not.toContain("victim-secret");
    const byRef = String(
      await gitShow.execute({ cwd: "refs-repo", ref: "refs/remotes/v/main", path: "creds.txt" }),
    );
    expect(byRef).toContain("holds a link (refs/remotes/v)");
    expect(byRef).not.toContain("victim-secret");

    // (b) a file link deep under objects/pack/: the victim's pack files.
    const packRepo = join(workspace, "pack-repo");
    mkdirSync(packRepo);
    git(["init", "-q", "-b", "main"], packRepo);
    const victimPack = join(victim, ".git", "objects", "pack");
    for (const f of readdirSync(victimPack)) {
      symlinkSync(join(victimPack, f), join(packRepo, ".git", "objects", "pack", f));
    }
    const packShown = String(await gitShow.execute({ cwd: "pack-repo", ref: victimHead }));
    expect(packShown).toContain("objects/pack/");
    expect(packShown).not.toContain("victim-secret");
    // Slow by construction: about 25 git processes, one after another, are
    // half a second here but 1.4 s on a loaded CI runner, too close to bun's
    // default of 5 s.
  }, 20_000);

  test("a loose-object leaf link is refused: objects/<fanout>/<rest> leading out (C071)", async () => {
    // C071 residual: the deep scan walked objects/pack and objects/info but
    // left the loose fan-out at depth one, so a symlink planted at a real
    // fan-out dir's leaf — objects/ab/cdef… -> the victim's loose object —
    // was never seen, and git read the borrowed object by hash. A fresh,
    // un-gc'd repository keeps every object loose, so this is the common case.
    const victim = victimRepo("loose");
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();
    const fanout = victimHead.slice(0, 2);
    const rest = victimHead.slice(2);
    // The victim's commit object is loose (no gc): confirm the fixture.
    expect(existsSync(join(victim, ".git", "objects", fanout, rest))).toBe(true);

    const looseRepo = join(workspace, "loose-repo");
    mkdirSync(looseRepo);
    git(["init", "-q", "-b", "main"], looseRepo);
    const dir = join(looseRepo, ".git", "objects", fanout);
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(victim, ".git", "objects", fanout, rest), join(dir, rest));

    const shown = String(await gitShow.execute({ cwd: "loose-repo", ref: victimHead }));
    expect(shown).toContain(`holds a link (objects/${fanout}/${rest})`);
    expect(shown).toContain("outside the workspace");
    expect(shown).not.toContain("victim-secret");
  });

  test("a link at objects/info/<file> leading out is refused (objects/info stays covered)", async () => {
    // Kills a mutant that drops objects/info from the deep scan: git reads
    // objects/info/{packs,commit-graph,…} by name, so a link there leaks the
    // file it names just as objects/pack does.
    const out = outsideDir("info-target");
    writeFileSync(join(out, "borrowed"), "x\n");
    const infoRepo = join(workspace, "info-repo");
    mkdirSync(infoRepo);
    git(["init", "-q", "-b", "main"], infoRepo);
    mkdirSync(join(infoRepo, ".git", "objects", "info"), { recursive: true });
    symlinkSync(join(out, "borrowed"), join(infoRepo, ".git", "objects", "info", "commit-graph"));

    const shown = String(await gitLog.execute({ cwd: "info-repo" }));
    expect(shown).toContain("holds a link (objects/info/commit-graph)");
    expect(shown).toContain("outside the workspace");
  });

  test("an inside-staying refs/ directory link whose child leads out is refused (C071)", async () => {
    // C071 residual: deepLinkLeadingOut `continue`d on any link staying inside
    // the workspace, so it never looked beneath an in-workspace directory
    // link. refs/remotes -> ws/stage (inside) with ws/stage/v -> the victim's
    // heads (outside) let git resolve refs/remotes/v/main to the victim's ref
    // file, and bootstrapped the victim tip SHA from GitBranchList's error.
    const victim = victimRepo("refs-double");
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();
    const stage = join(workspace, "stage");
    mkdirSync(stage);
    const double = join(workspace, "double");
    mkdirSync(double);
    git(["init", "-q", "-b", "main"], double);
    symlinkSync(stage, join(double, ".git", "refs", "remotes"));
    symlinkSync(join(victim, ".git", "refs", "heads"), join(stage, "v"));
    // Plain git resolves the victim's ref through the two links.
    expect(git(["rev-parse", "refs/remotes/v/main"], double).stdout.trim()).toBe(victimHead);

    const byRef = String(
      await gitShow.execute({ cwd: "double", ref: "refs/remotes/v/main", path: "creds.txt" }),
    );
    expect(byRef).toContain("holds a link (refs/remotes/v)");
    expect(byRef).toContain("outside the workspace");
    expect(byRef).not.toContain("victim-secret");
    // The branch listing must not disclose the victim tip SHA in its error.
    const branches = String(await gitBranchList.execute({ cwd: "double", remote: true }));
    expect(branches).toContain("outside the workspace");
    expect(branches).not.toContain(victimHead);
  });

  test("an inside-staying refs/ link that points at an ancestor does not loop the scan", async () => {
    // The descent into inside-staying directory links is realpath-guarded, so
    // a link pointing back up (refs/loop -> the git dir) terminates instead of
    // recursing forever; a normal repository still opens.
    const loopRepo = join(workspace, "loop-repo");
    mkdirSync(loopRepo);
    git(["init", "-q", "-b", "main"], loopRepo);
    writeFileSync(join(loopRepo, "f.txt"), "in-workspace\n");
    commitAll(loopRepo, "loop commit", D3);
    symlinkSync(join(loopRepo, ".git"), join(loopRepo, ".git", "refs", "loop"));
    const out = JSON.parse(String(await gitLog.execute({ cwd: "loop-repo" })));
    expect(out.commits[0].subject).toBe("loop commit");
  });

  test("a .git/hooks, .git/lfs or info/exclude linked outside is not history: the repository still works", async () => {
    // Sharing hooks by symlinking .git/hooks predates core.hooksPath, and
    // relocating .git/lfs to another disk is common. Neither moves the
    // working tree, refs or objects.
    const shared = outsideDir("shared-hooks");
    const lfs = outsideDir("shared-lfs");
    const exclude = join(outsideDir("shared-info"), "exclude");
    writeFileSync(exclude, "*.log\n");
    rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
    symlinkSync(shared, join(repo, ".git", "hooks"));
    symlinkSync(lfs, join(repo, ".git", "lfs"));
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    rmSync(join(repo, ".git", "info", "exclude"), { force: true });
    symlinkSync(exclude, join(repo, ".git", "info", "exclude"));
    writeFileSync(join(repo, "noise.log"), "x\n");
    const status = await call(gitStatus);
    expect(status.branch).toBe("main");
    // The linked exclude file is honoured.
    expect(JSON.stringify(status)).not.toContain("noise.log");
    const branch = await call(gitBranchCreate, { name: "with-shared-hooks" });
    expect(branch.created).toBe("with-shared-hooks");

    // A link that does carry history (reflogs a write appends to) still
    // refuses the repository.
    rmSync(join(repo, ".git", "logs"), { recursive: true, force: true });
    symlinkSync(outsideDir("logs-out"), join(repo, ".git", "logs"));
    const refused = String(await gitStatus.execute({ cwd: "repo" }));
    expect(refused).toContain("holds a link (logs) leading outside");
  });

  test("an inherited GIT_DIR or GIT_WORK_TREE never redirects a tool", async () => {
    const victim = victimRepo("env");
    const victimHead = git(["rev-parse", "HEAD"], victim).stdout.trim();
    const saved = { dir: process.env["GIT_DIR"], tree: process.env["GIT_WORK_TREE"] };
    process.env["GIT_DIR"] = join(victim, ".git");
    process.env["GIT_WORK_TREE"] = victim;
    try {
      const out = await call(gitLog);
      expect(JSON.stringify(out)).not.toContain(victimHead);
      expect(out.commits[0].subject).toBe("second commit");
    } finally {
      if (saved.dir === undefined) Reflect.deleteProperty(process.env, "GIT_DIR");
      else process.env["GIT_DIR"] = saved.dir;
      if (saved.tree === undefined) Reflect.deleteProperty(process.env, "GIT_WORK_TREE");
      else process.env["GIT_WORK_TREE"] = saved.tree;
    }
  });

  test("every run carries a discovery ceiling at the workspace root", async () => {
    const parent = outsideDir("ceiling");
    initRepo(parent);
    mkdirSync(join(parent, "harness"));
    process.chdir(join(parent, "harness"));
    // Without the ceiling this finds the enclosing repository.
    expect(git(["rev-parse", "--show-toplevel"], join(parent, "harness")).code).toBe(0);
    const run = await runGit(["rev-parse", "--show-toplevel"], {
      cwd: join(parent, "harness"),
      timeoutMs: 10_000,
      readOnly: true,
    });
    expect({ code: run.code, notRepo: /not a git repository/i.test(run.stderr) }).toEqual({
      code: 128,
      notRepo: true,
    });
  });

  test("control: a workspace that is a linked worktree of an outside repository still opens", async () => {
    const main = victimRepo("wt-main");
    const base = outsideDir("wt-base");
    const wt = join(base, "wt");
    expect(git(["worktree", "add", "-q", "-b", "wtb", wt], main).code).toBe(0);
    process.chdir(wt);
    const out = JSON.parse(String(await gitStatus.execute({ cwd: "." })));
    expect(out.branch).toBe("wtb");
  });

  test("control: a workspace that is a submodule checkout still opens", async () => {
    const sub = victimRepo("sm-sub");
    const sup = outsideDir("sm-super");
    initRepo(sup);
    expect(
      git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod"], sup).code,
    ).toBe(0);
    process.chdir(join(sup, "mod"));
    const out = JSON.parse(String(await gitStatus.execute({ cwd: "." })));
    expect(out.clean).toBe(true);
    // Slow by construction: about 30 git processes, one after another, take
    // most of a second here and on a loaded CI runner, too close to bun's
    // default of 5 s.
  }, 20_000);

  test("control: a worktree GitWorktreeAdd made inside the workspace opens", async () => {
    const added = await call(gitWorktreeAdd, { path: "inner-wt", createBranch: "inner" });
    expect(String(JSON.stringify(added))).not.toContain(REFUSED);
    const out = JSON.parse(String(await gitStatus.execute({ cwd: "inner-wt" })));
    expect(out.branch).toBe("inner");
  });
});

/**
 * A ref is a path into the workspace too, because git's option parser reads a
 * bare argv word starting with "-" as an option. `--output=<file>` on a read
 * command writes anywhere on the disk, and `-D` in a name position turns a
 * create into a delete — so each of these asserts the damage did not happen,
 * not merely that a refusal sentence came back.
 */
describe("containment of refs — option injection", () => {
  test("GitLog cannot be turned into a write with --output", async () => {
    const outside = join(tmpdir(), `crewhaus-tool-git-pwned-${process.pid}.txt`);
    rmSync(outside, { force: true });
    const out = await gitLog.execute({ cwd: "repo", range: `--output=${outside}` });
    expect(String(out)).toContain("may not begin with");
    expect(existsSync(outside)).toBe(false);
    rmSync(outside, { force: true });
  });

  test("GitDiff cannot be turned into a write with --output", async () => {
    const outside = join(tmpdir(), `crewhaus-tool-git-pwned-diff-${process.pid}.txt`);
    rmSync(outside, { force: true });
    const out = await gitDiff.execute({ cwd: "repo", ref: `--output=${outside}` });
    expect(String(out)).toContain("may not begin with");
    expect(existsSync(outside)).toBe(false);
    rmSync(outside, { force: true });
  });

  test("GitBranchCreate cannot be turned into a branch delete", async () => {
    git(["branch", "victim"], repo);
    const out = await gitBranchCreate.execute({ cwd: "repo", name: "-D", startPoint: "victim" });
    expect(String(out)).toContain("may not begin with");
    expect(git(["rev-parse", "--verify", "victim"], repo).code).toBe(0);
  });

  test("every tool taking a ref refuses an option-shaped one", async () => {
    const cases: Array<[RegisteredTool, Record<string, unknown>]> = [
      [gitBlame, { path: "README.md", ref: "--reverse" }],
      [gitBranchDelete, { name: "--all" }],
      [gitBranchList, { contains: "--merged" }],
      [gitCherryPick, { refs: ["--quit"] }],
      [gitMergeBase, { a: "--all", b: "HEAD" }],
      [gitResetPaths, { paths: ["README.md"], ref: "--hard" }],
      [gitShow, { ref: "--output=/dev/null" }],
      [gitSwitch, { branch: "--orphan" }],
      [gitTagCreate, { name: "--delete" }],
      [gitWorktreeAdd, { path: "wt", ref: "--force" }],
    ];
    for (const [tool, input] of cases) {
      const out = String(await tool.execute({ cwd: "repo", ...input }));
      expect({ name: tool.name, refused: out.includes("may not begin with") }).toEqual({
        name: tool.name,
        refused: true,
      });
    }
    // The refusals above must have changed nothing.
    expect((await call(gitStatus)).clean).toBe(true);
    expect(existsSync(join(workspace, "wt"))).toBe(false);
    // Slow by construction: about 30 git processes, one after another, take
    // most of a second here and on a loaded CI runner, too close to bun's
    // default of 5 s.
  }, 20_000);

  test("GitRevParse refuses a ref carrying a newline, which would misalign the batch", async () => {
    const out = await gitRevParse.execute({ cwd: "repo", refs: ["HEAD\nHEAD", "no-such-ref"] });
    expect(String(out)).toContain("newline");
  });

  test("a dash inside a name is still perfectly legal", async () => {
    const created = await call(gitBranchCreate, { name: "feature-with-dash" });
    expect(created.sha).toMatch(/^[0-9a-f]{40}$/);
    const tagged = await call(gitTagCreate, { name: "v1.0-rc1" });
    expect(tagged.created).toBe("v1.0-rc1");
    const shown = await call(gitShow, { ref: "v1.0-rc1", patch: false });
    expect(shown.commit.subject).toBe("second commit");
  });
});

describe("refusing a directory that is not a repository", () => {
  test("names that as the reason, rather than leaking git's exit code", async () => {
    const out = await gitStatus.execute({ cwd: "plain" });
    expect(String(out)).toContain("not a git repository");
  });

  test("a cwd that does not exist is refused as such", async () => {
    const out = await gitLog.execute({ cwd: "no-such-dir" });
    expect(String(out)).toContain("not an existing directory");
  });

  test("every tool refuses a non-repository rather than throwing", async () => {
    for (const tool of GIT_TOOLS) {
      const out = await tool.execute({
        cwd: "plain",
        // Fields various tools require; extras are ignored by the others.
        paths: ["README.md"],
        path: "README.md",
        message: "m",
        name: "n",
        branch: "b",
        refs: ["HEAD"],
        a: "HEAD",
        b: "HEAD",
        patch: "diff --git a/x b/x\n",
      });
      expect({ name: tool.name, refused: String(out).includes("not a git repository") }).toEqual({
        name: tool.name,
        refused: true,
      });
    }
    // Slow by construction: about 35 git processes, one after another, take
    // most of a second here and on a loaded CI runner, too close to bun's
    // default of 5 s.
  }, 20_000);
});

// ---------------------------------------------------------------------------

describe("GitStatus", () => {
  test("a clean checkout reports clean, on the right branch", async () => {
    const out = await call(gitStatus);
    expect(out.clean).toBe(true);
    expect(out.branch).toBe("main");
    expect(out.detached).toBe(false);
    expect(out.head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("separates unstaged, staged and untracked", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\nmore\n");
    writeFileSync(join(repo, "new.txt"), "fresh\n");
    writeFileSync(join(repo, "src/app.ts"), "export const a = 2;\n");
    git(["add", "src/app.ts"], repo);

    const out = await call(gitStatus);
    expect(out.clean).toBe(false);
    expect(out.staged.map((e: { path: string }) => e.path)).toEqual(["src/app.ts"]);
    expect(out.unstaged.map((e: { path: string }) => e.path)).toEqual(["README.md"]);
    expect(out.untracked).toEqual(["new.txt"]);
  });

  test("reports a rename with the path it came from", async () => {
    git(["mv", "src/app.ts", "src/main.ts"], repo);
    const out = await call(gitStatus);
    expect(out.staged[0]).toMatchObject({ path: "src/main.ts", from: "src/app.ts", index: "R" });
  });

  test("a detached HEAD is reported as such", async () => {
    git(["checkout", "--detach", "HEAD"], repo);
    const out = await call(gitStatus);
    expect(out.detached).toBe(true);
    expect(out.branch).toBe(null);
  });
});

describe("GitDiff", () => {
  beforeEach(() => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\nthird\n");
  });

  test("numstat counts the lines that changed", async () => {
    const out = await call(gitDiff, { mode: "numstat" });
    expect(out.files).toBe(1);
    expect(out.added).toBe(1);
    expect(out.removed).toBe(0);
    expect(out.changes[0].path).toBe("README.md");
  });

  test("nameOnly lists paths, sorted", async () => {
    writeFileSync(join(repo, "src/app.ts"), "export const a = 3;\n");
    const out = await call(gitDiff, { mode: "nameOnly" });
    expect(out.paths).toEqual(["README.md", "src/app.ts"]);
  });

  test("patch mode returns the hunks", async () => {
    const out = await call(gitDiff, { mode: "patch" });
    expect(out.patch).toContain("+third");
    expect(out.empty).toBe(false);
  });

  test("stat mode is the default and summarizes", async () => {
    const out = await call(gitDiff);
    expect(out.mode).toBe("stat");
    expect(out.stat).toContain("README.md");
  });

  test("staged diffs the index, so an unstaged edit is invisible to it", async () => {
    const out = await call(gitDiff, { staged: true, mode: "numstat" });
    expect(out.files).toBe(0);
  });

  test("a path filter narrows the diff", async () => {
    const out = await call(gitDiff, { mode: "nameOnly", paths: ["src"] });
    expect(out.paths).toEqual([]);
  });

  test("a range diffs two commits", async () => {
    const out = await call(gitDiff, { mode: "numstat", range: "HEAD~1..HEAD" });
    expect(out.changes[0]).toMatchObject({ path: "README.md", added: 1, removed: 0 });
  });

  test("ref and range together is a caller mistake, reported as a sentence", async () => {
    const out = await gitDiff.execute({ cwd: "repo", ref: "HEAD", range: "a..b" });
    expect(String(out)).toContain("either `ref` or `range`");
  });

  test("an unknown ref comes back as a readable failure, not a throw", async () => {
    const out = await gitDiff.execute({ cwd: "repo", ref: "no-such-ref" });
    expect(String(out)).toContain("GitDiff failed");
  });
});

describe("GitLog", () => {
  test("returns structured commits, newest first, with pinned dates", async () => {
    const out = await call(gitLog);
    expect(out.count).toBe(2);
    expect(out.commits[0].subject).toBe("second commit");
    // git renders a zero offset as "Z" in some versions and "+00:00" in
    // others, so pin the instant rather than the spelling.
    expect(out.commits[0].authorDate).toMatch(/^2026-01-03T04:05:06/);
    expect(out.commits[1].subject).toBe("initial commit");
    expect(out.commits[1].body).toBe("body line one\nbody line two");
    expect(out.commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(out.commits[0].authorEmail).toBe("author@example.com");
  });

  test("a subject full of separator-looking characters survives the format", async () => {
    const nasty = "fix: a|b\tc %H and 'quotes'";
    writeFileSync(join(repo, "README.md"), "hello\nworld\nnasty\n");
    commitAll(repo, nasty, D3);
    const out = await call(gitLog, { maxCount: 1 });
    expect(out.commits[0].subject).toBe(nasty);
  });

  test("maxCount bounds the result", async () => {
    const out = await call(gitLog, { maxCount: 1 });
    expect(out.count).toBe(1);
  });

  test("a range selects only the commits it names", async () => {
    const out = await call(gitLog, { range: "HEAD~1..HEAD" });
    expect(out.commits.map((c: { subject: string }) => c.subject)).toEqual(["second commit"]);
  });

  test("a path filter selects only commits touching it", async () => {
    const out = await call(gitLog, { paths: ["src/app.ts"] });
    expect(out.count).toBe(1);
    expect(out.commits[0].subject).toBe("initial commit");
  });

  test("an author filter matches on name or email", async () => {
    expect((await call(gitLog, { author: "author@example.com" })).count).toBe(2);
    expect((await call(gitLog, { author: "nobody@example.com" })).count).toBe(0);
  });

  test("the same call twice returns the same bytes", async () => {
    const a = await gitLog.execute({ cwd: "repo" });
    const b = await gitLog.execute({ cwd: "repo" });
    expect(a).toBe(b);
  });
});

describe("GitShow", () => {
  test("returns a file's contents at a ref without checking it out", async () => {
    const out = await call(gitShow, { ref: "HEAD~1", path: "README.md" });
    expect(out.content).toBe("hello\n");
    // The working tree is untouched by a read.
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\n");
  });

  test("returns a commit's metadata and patch", async () => {
    const out = await call(gitShow);
    expect(out.commit.subject).toBe("second commit");
    expect(out.patch).toContain("+world");
  });

  test("patch can be omitted when only the metadata is wanted", async () => {
    const out = await call(gitShow, { patch: false });
    expect(out.commit.subject).toBe("second commit");
    expect(out.patch).toBeUndefined();
  });

  test("a missing path is a readable failure", async () => {
    const out = await gitShow.execute({ cwd: "repo", path: "nope.txt" });
    expect(String(out)).toContain("GitShow failed");
  });
});

describe("GitBlame", () => {
  test("attributes each line to the commit that introduced it", async () => {
    const log = await call(gitLog);
    const [second, first] = log.commits;
    const out = await call(gitBlame, { path: "README.md" });
    expect(out.count).toBe(2);
    expect(out.lines[0]).toMatchObject({ line: 1, sha: first.sha, content: "hello" });
    expect(out.lines[1]).toMatchObject({ line: 2, sha: second.sha, content: "world" });
    expect(out.lines[0].date).toBe(D1);
  });

  test("a line range narrows the result", async () => {
    const out = await call(gitBlame, { path: "README.md", startLine: 2, endLine: 2 });
    expect(out.count).toBe(1);
    expect(out.lines[0].content).toBe("world");
  });

  test("a backwards range is rejected with an explanation", async () => {
    const out = await gitBlame.execute({
      cwd: "repo",
      path: "README.md",
      startLine: 5,
      endLine: 2,
    });
    expect(String(out)).toContain("runs forwards");
  });

  test("maxLines caps the records and says so", async () => {
    const out = await call(gitBlame, { path: "README.md", maxLines: 1 });
    expect(out.count).toBe(1);
    expect(out.truncated).toBe(true);
  });
});

describe("GitBranchList, GitTagList, GitRemoteList", () => {
  test("branches come back sorted, with the current one named", async () => {
    git(["branch", "topic"], repo);
    git(["branch", "another"], repo);
    const out = await call(gitBranchList);
    expect(out.current).toBe("main");
    expect(out.branches.map((b: { name: string }) => b.name)).toEqual(["another", "main", "topic"]);
  });

  test("contains filters to branches holding a commit", async () => {
    git(["branch", "topic"], repo);
    const out = await call(gitBranchList, { contains: "HEAD" });
    expect(out.branches.map((b: { name: string }) => b.name)).toEqual(["main", "topic"]);
  });

  test("tags report whether they are annotated and which commit they mark", async () => {
    git(["tag", "v1.0"], repo);
    git(["tag", "-a", "v2.0", "-m", "release two"], repo, {
      GIT_AUTHOR_DATE: D3,
      GIT_COMMITTER_DATE: D3,
    });
    const out = await call(gitTagList);
    expect(out.tags.map((t: { name: string }) => t.name)).toEqual(["v1.0", "v2.0"]);
    expect(out.tags[0].annotated).toBe(false);
    expect(out.tags[1].annotated).toBe(true);
    expect(out.tags[1].subject).toBe("release two");
    const head = git(["rev-parse", "HEAD"], repo).stdout.trim();
    expect(out.tags[1].commit).toBe(head);
  });

  test("a tag pattern narrows the list", async () => {
    git(["tag", "v1.0"], repo);
    git(["tag", "other"], repo);
    const out = await call(gitTagList, { pattern: "v*" });
    expect(out.tags.map((t: { name: string }) => t.name)).toEqual(["v1.0"]);
  });

  test("a token in a remote's URL, or in an insteadOf rewrite, is masked (C051)", async () => {
    const tok = ["gh", "p_", "FAKE", "0123456789abcdefABCDEF0123456789ab"].join("");
    git(["remote", "add", "origin", `https://x-access-token:${tok}@example.invalid/x.git`], repo);
    // The CI pattern: a clean remote, and a repo-local rewrite that adds a token.
    git(["remote", "add", "deps", "https://deps.invalid/y.git"], repo);
    git(["config", `url.https://${tok}@deps.invalid/.insteadOf`, "https://deps.invalid/"], repo);
    const text = await gitRemoteList.execute({ cwd: "repo" });
    expect(String(text)).not.toContain(tok);
    const out = JSON.parse(String(text)) as { remotes: Array<Record<string, unknown>> };
    expect(out.remotes).toEqual([
      {
        name: "deps",
        fetch: "https://***@deps.invalid/y.git",
        push: "https://***@deps.invalid/y.git",
        credentialsRedacted: true,
      },
      {
        name: "origin",
        fetch: "https://***@example.invalid/x.git",
        push: "https://***@example.invalid/x.git",
        credentialsRedacted: true,
      },
    ]);
  });

  test("an error that quotes a remote's URL does not quote its credential", () => {
    const tok = ["gh", "p_", "FAKE", "0123456789abcdefABCDEF0123456789ab"].join("");
    const message = failure("GitRemoteList", {
      code: 128,
      stdout: "",
      stderr: `fatal: repository 'https://x-access-token:${tok}@example.invalid/x.git/' not found`,
      timedOut: false,
      truncated: false,
      args: ["remote", "-v"],
    });
    expect(message).not.toContain(tok);
    expect(message).toContain("example.invalid/x.git");
  });

  test("remotes are read from config, never contacted", async () => {
    git(["remote", "add", "origin", "https://example.invalid/x.git"], repo);
    const out = await call(gitRemoteList);
    expect(out.remotes).toEqual([
      {
        name: "origin",
        fetch: "https://example.invalid/x.git",
        push: "https://example.invalid/x.git",
      },
    ]);
  });
});

describe("GitMergeBase and GitRevParse", () => {
  test("finds the common ancestor of two branches", async () => {
    const base = git(["rev-parse", "HEAD"], repo).stdout.trim();
    git(["switch", "-c", "topic"], repo);
    writeFileSync(join(repo, "topic.txt"), "t\n");
    commitAll(repo, "topic commit", D3);
    git(["switch", "main"], repo);
    writeFileSync(join(repo, "main.txt"), "m\n");
    commitAll(repo, "main commit", D3);

    const out = await call(gitMergeBase, { a: "main", b: "topic" });
    expect(out.found).toBe(true);
    expect(out.mergeBase).toBe(base);
  });

  test("two unrelated histories report found:false rather than an error", async () => {
    git(["checkout", "--orphan", "island"], repo);
    writeFileSync(join(repo, "island.txt"), "i\n");
    git(["add", "-A"], repo);
    git(["commit", "-m", "island"], repo, { GIT_AUTHOR_DATE: D3, GIT_COMMITTER_DATE: D3 });
    const out = await call(gitMergeBase, { a: "main", b: "island" });
    expect(out.found).toBe(false);
    expect(out.mergeBase).toBe(null);
  });

  test("needs two refs unless asked for a fork point", async () => {
    const out = await gitMergeBase.execute({ cwd: "repo", a: "main" });
    expect(String(out)).toContain("needs two refs");
  });

  test("resolves refs to shas and types in one batch, flagging the unknown", async () => {
    git(["tag", "-a", "v1.0", "-m", "one"], repo, {
      GIT_AUTHOR_DATE: D3,
      GIT_COMMITTER_DATE: D3,
    });
    const head = git(["rev-parse", "HEAD"], repo).stdout.trim();
    const out = await call(gitRevParse, { refs: ["HEAD", "v1.0", "no-such-ref"] });
    expect(out.objects[0]).toEqual({ ref: "HEAD", sha: head, type: "commit", missing: false });
    expect(out.objects[1].type).toBe("tag");
    expect(out.objects[2]).toEqual({
      ref: "no-such-ref",
      sha: null,
      type: null,
      missing: true,
    });
  });

  test("reports repository info with no refs asked for", async () => {
    const out = await call(gitRevParse);
    expect(out.root).toBe(repo);
    expect(out.branch).toBe("main");
    expect(out.detached).toBe(false);
    expect(out.objects).toEqual([]);
  });
});

describe("GitFileHistory", () => {
  test("follows a file across a rename and reports the names it has had", async () => {
    git(["mv", "src/app.ts", "src/main.ts"], repo);
    commitAll(repo, "rename app to main", D3);

    const out = await call(gitFileHistory, { path: "src/main.ts" });
    expect(out.count).toBe(2);
    expect(out.commits[0].subject).toBe("rename app to main");
    expect(out.commits[0].changes[0]).toMatchObject({ path: "src/main.ts", from: "src/app.ts" });
    expect(out.knownPaths).toEqual(["src/app.ts", "src/main.ts"]);
  });
});

describe("GitConflicts", () => {
  beforeEach(() => {
    git(["switch", "-c", "feature"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nfeature side\n");
    commitAll(repo, "feature change", D3);
    git(["switch", "main"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nmain side\n");
    commitAll(repo, "main change", D3);
    const merge = git(["merge", "feature"], repo, {
      GIT_AUTHOR_DATE: D3,
      GIT_COMMITTER_DATE: D3,
    });
    // The fixture is only useful if the merge really did conflict.
    expect(merge.code).not.toBe(0);
  });

  test("lists the conflicted paths and locates the markers by line", async () => {
    const out = await call(gitConflicts);
    expect(out.clean).toBe(false);
    expect(out.conflicted).toBe(1);
    expect(out.files[0].path).toBe("README.md");
    const region = out.files[0].regions[0];
    expect(region.startLine).toBe(2);
    expect(region.separatorLine).toBeGreaterThan(region.startLine);
    expect(region.endLine).toBeGreaterThan(region.separatorLine);
    expect(region.oursLabel).toBe("HEAD");
  });

  test("GitStatus agrees that the path is conflicted", async () => {
    const out = await call(gitStatus);
    expect(out.conflicted).toEqual([{ path: "README.md", code: "UU" }]);
  });

  test("a clean tree reports clean with no files", async () => {
    git(["merge", "--abort"], repo);
    const out = await call(gitConflicts);
    expect(out).toMatchObject({ clean: true, conflicted: 0, files: [] });
  });
});

// ---------------------------------------------------------------------------

describe("GitAdd, GitResetPaths and GitCommit", () => {
  test("staging then unstaging leaves the file on disk untouched", async () => {
    writeFileSync(join(repo, "new.txt"), "fresh\n");

    const added = await call(gitAdd, { paths: ["new.txt"] });
    expect(added.staged).toEqual(["new.txt"]);
    expect((await call(gitStatus)).staged.map((e: { path: string }) => e.path)).toEqual([
      "new.txt",
    ]);

    const reset = await call(gitResetPaths, { paths: ["new.txt"] });
    expect(reset.worktreeUntouched).toBe(true);
    const after = await call(gitStatus);
    expect(after.staged).toEqual([]);
    expect(after.untracked).toEqual(["new.txt"]);
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("fresh\n");
  });

  test("GitResetPaths has no whole-tree or --hard form in its schema", () => {
    const shape = Object.keys(
      (gitResetPaths.inputSchema as unknown as { shape: Record<string, unknown> }).shape,
    ).sort();
    expect(shape).toEqual(["cwd", "paths", "ref", "timeout"]);
    expect(gitResetPaths.inputSchema.safeParse({ paths: ["a"], hard: true }).success).toBe(true);
    // An unknown key is stripped by zod rather than forwarded to git.
    const parsed = gitResetPaths.inputSchema.safeParse({ paths: ["a"], hard: true });
    expect(parsed.success && Object.keys(parsed.data)).toEqual(["paths"]);
  });

  test("update stages tracked edits but not new files", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\nedited\n");
    writeFileSync(join(repo, "untracked.txt"), "x\n");
    await call(gitAdd, { paths: ["."], update: true });
    const out = await call(gitStatus);
    expect(out.staged.map((e: { path: string }) => e.path)).toEqual(["README.md"]);
    expect(out.untracked).toEqual(["untracked.txt"]);
  });

  test("a commit with a pinned date is reproducible in its metadata", async () => {
    writeFileSync(join(repo, "new.txt"), "fresh\n");
    await call(gitAdd, { paths: ["new.txt"] });
    const out = await call(gitCommit, { message: "add new.txt", date: D3 });
    expect(out.committed).toBe(true);
    expect(out.commit.subject).toBe("add new.txt");
    expect(out.commit.authorDate).toMatch(/^2026-01-04T05:06:07/);
    expect(out.commit.commitDate).toMatch(/^2026-01-04T05:06:07/);
    expect(out.amended).toBe(false);
  });

  test("an explicit author is recorded", async () => {
    writeFileSync(join(repo, "new.txt"), "fresh\n");
    await call(gitAdd, { paths: ["new.txt"] });
    const out = await call(gitCommit, {
      message: "authored elsewhere",
      author: "Other Person <other@example.com>",
      date: D3,
    });
    expect(out.commit.author).toBe("Other Person");
    expect(out.commit.authorEmail).toBe("other@example.com");
  });

  test("nothing staged is a readable failure, not a throw", async () => {
    const out = await gitCommit.execute({ cwd: "repo", message: "empty" });
    expect(String(out)).toContain("GitCommit failed");
    expect(String(out)).toContain("nothing to commit");
  });

  test("amend is off unless asked for, and rewrites when it is", async () => {
    const before = (await call(gitLog)).count;
    const out = await call(gitCommit, { message: "reworded", amend: true, date: D3 });
    expect(out.amended).toBe(true);
    const after = await call(gitLog);
    expect(after.count).toBe(before);
    expect(after.commits[0].subject).toBe("reworded");
  });
});

describe("GitSwitch, GitBranchCreate and GitBranchDelete", () => {
  test("creates and switches to a branch", async () => {
    const out = await call(gitSwitch, { branch: "topic", create: true });
    expect(out.switched).toBe(true);
    expect(out.branch).toBe("topic");
    expect(out.detached).toBe(false);
    expect((await call(gitStatus)).branch).toBe("topic");
  });

  test("detaching reports a null branch", async () => {
    const out = await call(gitSwitch, { branch: "HEAD~1", detach: true });
    expect(out.detached).toBe(true);
    expect(out.branch).toBe(null);
  });

  test("create and detach together is refused", async () => {
    const out = await gitSwitch.execute({ cwd: "repo", branch: "x", create: true, detach: true });
    expect(String(out)).toContain("pick one");
  });

  test("creates a branch at a start point without switching", async () => {
    const parent = git(["rev-parse", "HEAD~1"], repo).stdout.trim();
    const out = await call(gitBranchCreate, { name: "from-parent", startPoint: "HEAD~1" });
    expect(out.sha).toBe(parent);
    expect((await call(gitStatus)).branch).toBe("main");
  });

  test("deleting an unmerged branch is refused until forced, and reports where it was", async () => {
    git(["switch", "-c", "topic"], repo);
    writeFileSync(join(repo, "topic.txt"), "t\n");
    commitAll(repo, "topic commit", D3);
    const tip = git(["rev-parse", "topic"], repo).stdout.trim();
    git(["switch", "main"], repo);

    const refused = await gitBranchDelete.execute({ cwd: "repo", name: "topic" });
    expect(String(refused)).toContain("GitBranchDelete failed");

    const out = await call(gitBranchDelete, { name: "topic", force: true });
    expect(out.deleted).toBe("topic");
    expect(out.wasAt).toBe(tip);
    expect(out.forced).toBe(true);
  });
});

describe("GitStashPush, GitStashList and GitStashPop", () => {
  test("parks a change, lists it, and restores it", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\nstashed\n");

    const pushed = await call(gitStashPush, { message: "wip-marker" });
    expect(pushed.pushed).toBe(true);
    expect(pushed.top.subject).toContain("wip-marker");
    expect((await call(gitStatus)).clean).toBe(true);

    const listed = await call(gitStashList);
    expect(listed.count).toBe(1);
    expect(listed.stashes[0].ref).toBe("stash@{0}");

    const popped = await call(gitStashPop, { stash: "stash@{0}" });
    expect(popped.dropped).toBe(true);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toContain("stashed");
    expect((await call(gitStashList)).count).toBe(0);
  });

  test("apply keeps the entry on the stack", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\nstashed\n");
    await call(gitStashPush, { message: "keepme" });
    const out = await call(gitStashPop, { apply: true });
    expect(out.dropped).toBe(false);
    expect((await call(gitStashList)).count).toBe(1);
  });

  test("a free-form revision is refused where a stash entry is expected", async () => {
    const out = await gitStashPop.execute({ cwd: "repo", stash: "HEAD" });
    expect(String(out)).toContain("stash@{0}");
  });
});

describe("GitTagCreate", () => {
  test("creates an annotated tag at HEAD", async () => {
    const head = git(["rev-parse", "HEAD"], repo).stdout.trim();
    const out = await call(gitTagCreate, { name: "v1.0", message: "first release" });
    expect(out.annotated).toBe(true);
    expect(out.commit).toBe(head);
    const listed = await call(gitTagList);
    expect(listed.tags[0].subject).toBe("first release");
  });

  test("creates a lightweight tag at a given ref", async () => {
    const parent = git(["rev-parse", "HEAD~1"], repo).stdout.trim();
    const out = await call(gitTagCreate, { name: "old", ref: "HEAD~1" });
    expect(out.annotated).toBe(false);
    expect(out.commit).toBe(parent);
  });

  test("an existing tag is not moved without force", async () => {
    await call(gitTagCreate, { name: "v1.0" });
    const out = await gitTagCreate.execute({ cwd: "repo", name: "v1.0" });
    expect(String(out)).toContain("GitTagCreate failed");
  });
});

describe("GitApplyPatch", () => {
  const linkOutsideDirs: string[] = [];
  const outsideForLinks = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-git-link-")));
    linkOutsideDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of linkOutsideDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("checks a patch without changing anything, then applies it", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\npatched\n");
    const diff = await call(gitDiff, { mode: "patch" });
    git(["checkout", "--", "README.md"], repo);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\n");

    const checked = await call(gitApplyPatch, { patch: diff.patch, check: true });
    expect(checked).toMatchObject({ applied: false, checkedOnly: true, wouldApply: true });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\n");

    const applied = await call(gitApplyPatch, { patch: diff.patch });
    expect(applied.applied).toBe(true);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\npatched\n");
  });

  test("a patch that does not apply reports why instead of throwing", async () => {
    const bogus = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,1 +1,2 @@",
      "-nothing like the real file",
      "+replacement",
      "",
    ].join("\n");
    const out = await call(gitApplyPatch, { patch: bogus, check: true });
    expect(out.applied).toBe(false);
    expect(out.reason).toContain("GitApplyPatch failed");
  });

  test("a patch creating a link into the run's own record is refused whole", async () => {
    const sessions = join(repo, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const ctx = { bridge: { protectedRoots: [sessions] } };
    const linking = (linkPath: string, target: string): string =>
      [
        `diff --git a/${linkPath} b/${linkPath}`,
        "new file mode 120000",
        "--- /dev/null",
        `+++ b/${linkPath}`,
        "@@ -0,0 +1 @@",
        `+${target}`,
        "\\ No newline at end of file",
        "",
      ].join("\n");
    const apply = async (patch: string): Promise<{ applied: boolean; reason?: string }> =>
      JSON.parse(String(await gitApplyPatch.execute({ cwd: "repo", patch }, ctx)));

    for (const [linkPath, target] of [
      [".crewhaus/journal", "sessions"],
      ["notes/log", "../.crewhaus/sessions/sess_00000000000000aa.jsonl"],
    ] as const) {
      const out = await apply(linking(linkPath, target));
      expect(`${linkPath} → ${out.applied}`).toBe(`${linkPath} → false`);
      expect(out.reason).toContain("would write where the runtime keeps its own record of the run");
      expect(out.reason).toContain(linkPath);
      expect(lstatExists(join(repo, linkPath))).toBe(false);
    }

    // A link that stays out of the record applies.
    const fine = await apply(linking("docs-link", "README.md"));
    expect(fine.applied).toBe(true);
  });

  test("credentialExcludes: each held name goes, and a name the bullet calls fine stays", () => {
    const names = [
      ".env",
      ".ENV",
      ".env.local",
      ".env.e",
      ".env.ex",
      ".env.exampl",
      ".env.examples",
      ".env.example.local",
      ".env.s",
      ".env.sampler",
      ".env.t",
      ".env.templates",
      ".npmrc",
      "deep/er/.env",
      "deep/er/.env.staging",
      "deep/.npmrc",
      "held/file",
      "HELD/other",
    ];
    const open = [
      ".env.example",
      ".env.sample",
      ".env.template",
      "deep/.env.sample",
      ".envrc",
      "env",
      "my.npmrc",
      "notes.env",
      "held2/file",
    ];
    for (const name of [...names, ...open]) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), "x\n");
    }
    const excludes = credentialExcludes(repo, [join(repo, "held"), "/elsewhere/entirely"]);
    expect(excludes.some((spec) => spec.includes("elsewhere"))).toBe(false);
    const listed = git(["ls-files", "-o", "--", ...excludes], repo).stdout.split("\n");
    expect(names.filter((name) => listed.includes(name))).toEqual([]);
    expect(open.filter((name) => !listed.includes(name))).toEqual([]);
    // From a subdirectory the names are read from the top all the same.
    const below = git(["ls-files", "-o", "--", ...excludes], join(repo, "deep")).stdout;
    expect(below).not.toContain(".npmrc");
    expect(below).toContain(".env.sample");
    expect(credentialExcludes(repo, [])).toEqual([]);
  });

  test("a patch writing into the run's own record (session logs, spilled results, proofs) is refused whole", async () => {
    // The floor reads `cwd`, never the files a patch names: these are the
    // names it would otherwise write unseen (design/0.8.0 §1 principle 1).
    const sessions = join(repo, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "sess_00000000000000aa.jsonl"), "real\n");
    const ctx = {
      bridge: {
        protectedRoots: [
          sessions,
          join(repo, ".crewhaus", "tool-results"),
          join(repo, ".crewhaus", "proofs"),
        ],
      },
    };
    const forging = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,3 @@",
      " hello",
      " world",
      "+more",
      "diff --git a/.crewhaus/sessions/sess_00000000000000aa.jsonl b/.crewhaus/sessions/sess_00000000000000aa.jsonl",
      "--- a/.crewhaus/sessions/sess_00000000000000aa.jsonl",
      "+++ b/.crewhaus/sessions/sess_00000000000000aa.jsonl",
      "@@ -1 +1 @@",
      "-real",
      "+forged",
      "",
    ].join("\n");
    const out = JSON.parse(
      String(await gitApplyPatch.execute({ cwd: "repo", patch: forging }, ctx)),
    ) as { applied: boolean; reason: string };
    expect(out.applied).toBe(false);
    expect(out.reason).toContain("would write where the runtime keeps its own record of the run");
    expect(out.reason).toContain(".crewhaus/sessions/sess_00000000000000aa.jsonl");
    expect(readFileSync(join(sessions, "sess_00000000000000aa.jsonl"), "utf8")).toBe("real\n");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\n");
    // A rename OUT of the record removes it: the old name is checked too.
    const moving = [
      "diff --git a/.crewhaus/sessions/sess_00000000000000aa.jsonl b/moved.jsonl",
      "similarity index 100%",
      "rename from .crewhaus/sessions/sess_00000000000000aa.jsonl",
      "rename to moved.jsonl",
      "",
    ].join("\n");
    const moved = JSON.parse(
      String(await gitApplyPatch.execute({ cwd: "repo", patch: moving }, ctx)),
    ) as { applied: boolean; reason: string };
    expect(moved.applied).toBe(false);
    expect(moved.reason).toContain("own record of the run");
    // The same README hunk alone applies.
    const plain = forging.split("diff --git a/.crewhaus")[0] as string;
    const fine = JSON.parse(
      String(await gitApplyPatch.execute({ cwd: "repo", patch: plain }, ctx)),
    ) as { applied: boolean };
    expect(fine.applied).toBe(true);
  });

  test("a place that cannot be looked up is refused with that reason", async () => {
    const add = (name: string, mode: string, text: string): string =>
      [
        `diff --git a/${name} b/${name}`,
        `new file mode ${mode}`,
        "--- /dev/null",
        `+++ b/${name}`,
        "@@ -0,0 +1 @@",
        `+${text}`,
        "\\ No newline at end of file",
        "",
      ].join("\n");
    symlinkSync("round", join(repo, "round"));
    const roots = [join(repo, ".crewhaus", "sessions")];
    for (const bridge of [{ protectedRoots: roots }, { credentialRoots: [join(repo, ".env")] }]) {
      const apply = async (patch: string): Promise<{ applied: boolean; reason: string }> =>
        JSON.parse(String(await gitApplyPatch.execute({ cwd: "repo", patch }, { bridge })));
      const link = await apply(add("l2", "120000", "round"));
      expect(link.applied).toBe(false);
      expect(link.reason).toMatch(/link l2( in the diff)?: its links loop/);
      expect(link.reason).not.toMatch(/credential|own record/);
      expect(lstatExists(join(repo, "l2"))).toBe(false);
      expect((await apply(add("l3", "120000", "README.md"))).applied).toBe(true);
      rmSync(join(repo, "l3"));
    }
    if (process.getuid?.() === 0) return; // root may search every directory
    mkdirSync(join(repo, "closed"));
    chmodSync(join(repo, "closed"), 0o000);
    try {
      const patch = add("closed/new.txt", "100644", "x");
      const ctx = { bridge: { protectedRoots: roots } };
      const out = JSON.parse(String(await gitApplyPatch.execute({ cwd: "repo", patch }, ctx)));
      expect(out.applied).toBe(false);
      expect(out.reason).toContain("the patch's closed/new.txt: a directory on the way");
      expect(out.reason).not.toContain("own record");
    } finally {
      chmodSync(join(repo, "closed"), 0o755);
    }
  });

  test("a patch reaching outside the working tree is refused by git itself", async () => {
    const escaping = [
      "diff --git a/../escape.txt b/../escape.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/../escape.txt",
      "@@ -0,0 +1 @@",
      "+pwned",
      "",
    ].join("\n");
    const out = await call(gitApplyPatch, { patch: escaping });
    expect(out.applied).toBe(false);
    // The refusal is only worth anything if the file really is not there.
    expect(existsSync(join(workspace, "escape.txt"))).toBe(false);
    expect(existsSync(join(repo, "escape.txt"))).toBe(false);
  });

  describe("a patch creating a symbolic link out of the workspace is refused (C070 enabler)", () => {
    const linkPatch = (path: string, target: string): string =>
      [
        `diff --git a/${path} b/${path}`,
        "new file mode 120000",
        "index 0000000..1111111",
        "--- /dev/null",
        `+++ b/${path}`,
        "@@ -0,0 +1 @@",
        `+${target}`,
        "\\ No newline at end of file",
        "",
      ].join("\n");

    test("an absolute target outside the workspace is refused, nothing planted", async () => {
      const outside = join(outsideForLinks(), "planted.rc");
      const out = await call(gitApplyPatch, { cwd: "repo", patch: linkPatch("evil", outside) });
      expect(out).toMatchObject({ applied: false, wouldApply: false });
      expect(out.reason).toContain("symbolic link (evil)");
      expect(out.reason).toContain("outside the workspace");
      expect(existsSync(join(repo, "evil"))).toBe(false);
      expect(existsSync(outside)).toBe(false);
    });

    test("a ../ target that climbs out of the workspace is refused", async () => {
      // repo is one level under the workspace root, so `../../x` leaves it.
      const out = await call(gitApplyPatch, {
        cwd: "repo",
        patch: linkPatch("up", "../../outside.rc"),
      });
      expect(out).toMatchObject({ applied: false, wouldApply: false });
      expect(out.reason).toContain("symbolic link (up)");
      expect(existsSync(join(repo, "up"))).toBe(false);
    });

    test("check mode refuses too, so it never reports 'would apply' for an escaping link", async () => {
      const out = await call(gitApplyPatch, {
        cwd: "repo",
        patch: linkPatch("evil2", "/etc/passwd"),
        check: true,
      });
      expect(out).toMatchObject({ applied: false, checkedOnly: true, wouldApply: false });
      expect(existsSync(join(repo, "evil2"))).toBe(false);
    });

    test("a link that stays inside the workspace still applies", async () => {
      const out = await call(gitApplyPatch, { cwd: "repo", patch: linkPatch("good", "README.md") });
      expect(out.applied).toBe(true);
      expect(lstatSync(join(repo, "good")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(repo, "good"))).toBe("README.md");
    });

    test("a link into a sibling directory of the repo applies: target inside the workspace, outside the repo", async () => {
      // The workspace holds sibling directories (here `repo` and `plain`); a
      // link from one into another points INSIDE the workspace and is
      // legitimate — a vendored dependency, a shared asset. It was wrongly
      // refused, and mislabelled "outside the workspace", when the bound was
      // the repository's top level instead of the workspace root.
      expect(existsSync(join(workspace, "plain"))).toBe(true);
      const out = await call(gitApplyPatch, { cwd: "repo", patch: linkPatch("sib", "../plain") });
      expect(out.applied).toBe(true);
      expect(lstatSync(join(repo, "sib")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(repo, "sib"))).toBe("../plain");
    });

    /** Apply it, checked first; `at` are the links that must not be there afterwards. */
    const refusedWhole = async (
      patch: string,
      at: readonly string[],
      bridge?: Record<string, readonly string[]>,
      cwd = "repo",
    ): Promise<string> => {
      let reason = "";
      for (const check of [true, false]) {
        const input = { cwd, patch, check };
        const out = JSON.parse(
          String(await gitApplyPatch.execute(input, bridge === undefined ? {} : { bridge })),
        );
        expect(out).toMatchObject({ applied: false, wouldApply: false });
        expect(at.filter((name) => lstatExists(join(repo, name)))).toEqual([]);
        reason = out.reason;
      }
      return reason;
    };

    test("where a new link leads is worked out link by link", async () => {
      symlinkSync(".", join(repo, "self"));
      const reason = await refusedWhole(linkPatch("new", "self/../../beside"), ["new"]);
      expect(reason).toContain("symbolic link (new)");
      expect(reason).toContain("outside the workspace");
      // `self/..` is the workspace, and what the link names there is inside.
      const inside = linkPatch("sib2", "self/../plain");
      expect((await call(gitApplyPatch, { patch: inside })).applied).toBe(true);
      expect(realpathSync(join(repo, "sib2"))).toBe(join(workspace, "plain"));
    });

    test("a link is judged from where its directory really is", async () => {
      mkdirSync(join(workspace, "far", "off"), { recursive: true });
      symlinkSync("../../repo", join(workspace, "far", "off", "alias"));
      const patch = linkPatch("up", "../../beside");
      for (const cwd of ["repo", "far/off/alias"]) {
        expect(await refusedWhole(patch, ["up"], undefined, cwd)).toContain("symbolic link (up)");
      }
      const inside = { cwd: "far/off/alias", patch: linkPatch("up", "../beside") };
      expect((await call(gitApplyPatch, inside)).applied).toBe(true);
    }, 20_000);

    /** Does the disk of these tests open an entry named `a` by the name `b`? */
    const oneOnDisk = (a: string, b: string): boolean => {
      const dir = mkdtempSync(join(workspace, "names-"));
      writeFileSync(join(dir, a), "");
      return existsSync(join(dir, b));
    };

    test("the links of one patch are judged together", async () => {
      const cases: ReadonlyArray<readonly [string, string, string, string, boolean?]> = [
        ["y", ".", "l", "y/../../beside"],
        ["a/b/y", "../..", "a/b/l", "y/../../beside"],
        ["c/y", "..", "a/l", "../c/y/../../beside"],
        // Spelled another way than the link it goes through: the disk says whether it does.
        ["a/b/y", "../..", "a/b/l", "Y/../../beside", oneOnDisk("y", "Y")],
        ["c/y", "..", "a/l", "../C/y/../../beside", oneOnDisk("c", "C")],
        ["\u00e9", ".", "l", "e\u0301/../../beside", oneOnDisk("\u00e9", "e\u0301")],
      ];
      for (const [first, firstText, second, secondText, one = true] of cases) {
        const links = [linkPatch(first, firstText), linkPatch(second, secondText)];
        if (!one) {
          const out = await call(gitApplyPatch, { patch: links.join(""), check: true });
          expect(out.wouldApply).toBe(true);
          continue;
        }
        for (const patch of [links.join(""), links.reverse().join("")]) {
          const reason = await refusedWhole(patch, [first, second]);
          expect(reason).toContain(`symbolic link (${second})`);
        }
      }
      const fine = linkPatch("a/b/y", "../..") + linkPatch("a/b/l", "y/README.md");
      expect((await call(gitApplyPatch, { patch: fine })).applied).toBe(true);
      expect(realpathSync(join(repo, "a/b/l"))).toBe(join(repo, "README.md"));
      // Each of these patches starts git several times, checked and applied.
    }, 60_000);

    const renamed = (from: string, to: string, kind = "rename"): string =>
      `diff --git a/${from} b/${to}\nsimilarity index 100%\n${kind} from ${from}\n${kind} to ${to}\n`;
    const added = (name: string): string =>
      `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x\n`;
    const removed = (name: string, text: string, mode = "100644"): string =>
      `diff --git a/${name} b/${name}\ndeleted file mode ${mode}\n--- a/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${text}\n${mode === "100644" ? "" : "\\ No newline at end of file\n"}`;
    /** The hunk that gives a link another text. */
    const retargeted = (name: string, from: string, to: string): string =>
      `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${from}\n\\ No newline at end of file\n+${to}\n\\ No newline at end of file\n`;
    const committedLink = (name: string, text: string): void => {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      symlinkSync(text, join(repo, name));
      commitAll(repo, `add ${name}`, D3);
    };

    /** Every entry below the workspace, `.git` included, with what it holds. */
    const everything = (below = "."): string[] =>
      readdirSync(join(workspace, below)).flatMap((entry) => {
        const name = join(below, entry);
        const at = join(workspace, name);
        const stats = lstatSync(at);
        if (stats.isSymbolicLink()) return [`${name} -> ${readlinkSync(at)}`];
        if (stats.isDirectory()) return [name, ...everything(name)];
        if (!stats.isFile()) return [`${name} ${stats.mode}`];
        return [`${name} ${stats.mode} ${Bun.hash(readFileSync(at))}`];
      });

    type Shape = {
      readonly how: string;
      /** The link to look at, and its text when it leads inside and when it leads out. */
      readonly at: string;
      readonly inside: string;
      readonly out: string;
      readonly setup?: (text: string) => void;
      readonly patch: (text: string) => string;
      readonly options?: Record<string, unknown>;
    };
    const TEXTS = { inside: "README.md", out: "../../beside" };
    const changedLink = { ...TEXTS, at: "m", setup: () => committedLink("m", "src") };
    const withIndexLine = (text: string): string => {
      const old = git(["rev-parse", "HEAD:m"], repo).stdout.trim();
      const next = "1".repeat(40);
      return `diff --git a/m b/m\nindex ${old}..${next} 120000\n${retargeted("m", "src", text)}`;
    };
    const shapes: readonly Shape[] = [
      ...["120000", "120000\r", "0120000", "120000 x", "120777"].map((mode) => ({
        ...TEXTS,
        how: `the mode line ${JSON.stringify(mode)}`,
        at: "n",
        patch: (text: string) => linkPatch("n", text).replace("mode 120000", `mode ${mode}`),
      })),
      {
        ...TEXTS,
        how: "the words `deleted file mode` after its hunk",
        at: "n",
        patch: (text) => `${linkPatch("n", text)}deleted file mode 120000\n`,
      },
      {
        ...TEXTS,
        how: "no +++ line",
        at: "n",
        patch: (text) =>
          linkPatch("n", text).replace("index 0000000..1111111\n--- /dev/null\n+++ b/n\n", ""),
      },
      { ...changedLink, how: "another target", patch: withIndexLine },
      {
        ...changedLink,
        how: "another target, with index",
        patch: withIndexLine,
        options: { index: true },
      },
      {
        ...changedLink,
        how: "another target, with threeWay",
        patch: withIndexLine,
        options: { threeWay: true },
      },
      {
        ...changedLink,
        how: "another target, without a header",
        patch: (text) => retargeted("m", "src", text),
      },
      ...["rename", "copy"].map((kind) => ({
        how: `a ${kind} to another depth`,
        at: "r",
        inside: "README.md",
        out: "../../../plain",
        setup: (text: string) => committedLink("src/deep/r", text),
        patch: () => renamed("src/deep/r", "r", kind),
      })),
      {
        how: "through a second link, beside one the patch takes away",
        at: "l",
        inside: "r2/README.md",
        out: "r2/../../beside",
        setup: () => {
          committedLink("r1", "src");
          committedLink("r2", ".");
        },
        patch: (text) => removed("r1", "src", "120000") + linkPatch("l", text),
      },
    ];
    for (const { how, at, inside, out, setup, patch, options } of shapes) {
      test(`a link that leads out is refused and one that stays inside applies: ${how}`, async () => {
        const start = git(["rev-parse", "HEAD"], repo).stdout.trim();
        setup?.(out);
        const bad = patch(out);
        const was = everything();
        for (const check of [true, false]) {
          const said = await call(gitApplyPatch, { patch: bad, check, ...options });
          expect(said).toMatchObject({ applied: false, wouldApply: false });
          expect(said.reason).toContain(`symbolic link (${at})`);
          expect(said.reason).toContain("outside the workspace");
          expect(everything()).toEqual(was);
        }
        git(["reset", "-q", "--hard", start], repo);
        setup?.(inside);
        const good = patch(inside);
        expect(await call(gitApplyPatch, { patch: good, check: true, ...options })).toMatchObject({
          wouldApply: true,
        });
        expect((await call(gitApplyPatch, { patch: good, ...options })).applied).toBe(true);
        expect(readlinkSync(join(repo, at))).toBe(inside);
      }, 20_000);
    }

    test("a link through a name the patch takes away or changes has no answer", async () => {
      committedLink("r1", "src");
      for (const gone of [removed("r1", "src", "120000"), renamed("r1", "r9")]) {
        const reason = await refusedWhole(gone + linkPatch("l", "r1/../x"), ["l", "r9"]);
        expect(reason).toContain("symbolic link (l)");
        expect(reason).toContain("cannot be looked up");
      }
      // Whichever of the two comes first, and wherever its old and its new text lead.
      const changes = [retargeted("r1", "src", "."), linkPatch("l", "r1/README.md")];
      for (const patch of [changes.join(""), changes.reverse().join("")]) {
        const reason = await refusedWhole(patch, ["l"]);
        expect(reason).toContain("cannot be looked up");
        expect(reason).toContain("apply that change first");
      }
      expect((await call(gitApplyPatch, { patch: changes[1] })).applied).toBe(true);
      expect((await call(gitApplyPatch, { patch: changes[0] })).applied).toBe(true);
      expect(readlinkSync(join(repo, "l"))).toBe("r1/README.md");
    }, 20_000);

    test("a link through a file that becomes a directory, or the other way round, has no answer", async () => {
      mkdirSync(join(repo, "empty"));
      mkdirSync(join(repo, "d"));
      writeFileSync(join(repo, "d", "k"), "k\n");
      writeFileSync(join(repo, "f"), "f\n");
      for (const patch of [
        added("empty") + linkPatch("l", "empty/other"),
        removed("f", "f") + linkPatch("l", "f/other"),
      ]) {
        expect(await refusedWhole(patch, ["l"])).toContain("cannot be looked up");
      }
      // Asked of what the trial holds, whatever left it there.
      const trial = new PatchTrial(repo);
      try {
        await trial.copy(["f"]);
        const at = join(trial.folder, "after", "f");
        rmSync(at);
        mkdirSync(at);
        expect(() => trial.entry("f/other", () => {})).toThrow("a name on the way");
      } finally {
        await trial.remove();
      }
      // Without a link one patch may do both.
      const swap = removed("d/k", "k") + added("d") + removed("f", "f") + added("f/x");
      expect((await call(gitApplyPatch, { patch: swap })).applied).toBe(true);
      expect(readFileSync(join(repo, "d"), "utf8")).toBe("x\n");
      expect(readFileSync(join(repo, "f", "x"), "utf8")).toBe("x\n");
    }, 20_000);

    test("a link written again with the text it had is judged like any other", async () => {
      const text = "y/../../beside";
      symlinkSync(text, join(repo, "l"));
      symlinkSync(text, join(repo, "k"));
      const gone = removed("l", text, "120000") + linkPatch("y", ".");
      for (const patch of [gone + linkPatch("l", text), gone + renamed("k", "l")]) {
        const was = everything();
        expect(await refusedWhole(patch, ["y"])).toContain("symbolic link (l)");
        expect(everything()).toEqual(was);
      }
    }, 20_000);

    test("a link the patch only copies from is not judged", async () => {
      committedLink("m", "../../beside");
      expect((await call(gitApplyPatch, { patch: renamed("m", "a/b/m", "copy") })).applied).toBe(
        true,
      );
      expect(readlinkSync(join(repo, "a/b/m"))).toBe("../../beside");
      expect(readlinkSync(join(repo, "m"))).toBe("../../beside");
    });

    const linkOnto = (text: string): string[] =>
      ["copy", "rename"].map((kind) => {
        const blob = git(["rev-parse", "HEAD:README.md"], repo).stdout.trim();
        return [
          "diff --git a/README.md b/d",
          "similarity index 50%",
          `${kind} from README.md`,
          `${kind} to d`,
          `index ${blob}..${"1".repeat(40)} 100644`,
          "--- a/README.md",
          "+++ b/d",
          "@@ -1,2 +1,2 @@",
          " hello",
          "-world",
          `+${text}`,
          "",
        ].join("\n");
      });

    test("a link's text is what git writes: its last newline, and the repository's whitespace setting", async () => {
      const marker = "\\ No newline at end of file\n";
      const open = linkPatch("n", "README.md").replace(marker, "");
      expect((await call(gitApplyPatch, { patch: open })).applied).toBe(true);
      expect(readlinkSync(join(repo, "n"))).toBe("README.md\n");
      const line = linkPatch("NAME", ".").replaceAll(/([ab])\/NAME/g, '"$1/y\\n"');
      const through = linkPatch("t", "y").replace(marker, "") + linkPatch("l", "t/../../beside");
      expect(await refusedWhole(line + through, ["y\n", "t", "l"])).toContain("symbolic link (l)");

      git(["config", "apply.whitespace", "fix"], repo);
      const blank = linkPatch("l", "src/../../.. ");
      expect(await refusedWhole(blank, ["l"])).toContain("symbolic link (l)");
      writeFileSync(join(repo, ".gitattributes"), "l -whitespace\n");
      expect((await call(gitApplyPatch, { patch: blank })).applied).toBe(true);
      expect(readlinkSync(join(repo, "l"))).toBe("src/../../.. ");
    }, 20_000);

    test("a section git passes over says nothing about a link that is there", async () => {
      symlinkSync(".", join(repo, "y"));
      const passed = "diff --git a/y b/y\nGARBAGE\nnew file mode 120000\n+++ b/y\n@@ x\n+src\n";
      const reason = await refusedWhole(linkPatch("l", "y/../../beside") + passed, ["l"]);
      expect(reason).toContain("symbolic link (l)");
    });

    test("a directory that holds more than the patch names is not replaced by a link", async () => {
      const kept = join(repo, "d", "kept");
      mkdirSync(join(repo, "d"));
      writeFileSync(join(repo, "d", "k"), "k\n");
      const swap = linkPatch("d", "src");
      const emptied = removed("d/k", "k");
      const refusedAsIs = async (): Promise<void> => {
        const was = everything();
        for (const check of [true, false]) {
          const out = await call(gitApplyPatch, { patch: swap, check });
          expect(out.applied).toBe(false);
          expect(out.wouldApply).not.toBe(true);
          expect(everything()).toEqual(was);
        }
      };
      writeFileSync(kept, "x");
      await refusedAsIs();
      expect((await call(gitApplyPatch, { patch: emptied })).applied).toBe(true);
      await refusedAsIs();
      rmSync(kept);
      expect(await Bun.spawn(["mkfifo", kept]).exited).toBe(0);
      await refusedAsIs();
      rmSync(kept);
      expect((await call(gitApplyPatch, { patch: swap })).applied).toBe(true);
      expect(readlinkSync(join(repo, "d"))).toBe("src");
    }, 20_000);

    test("a patch git gives up on is refused, whatever its names say", async () => {
      const dir = "x\nU y";
      mkdirSync(join(repo, dir));
      writeFileSync(join(repo, dir, "other"), "x");
      const named = linkPatch("NAME", "src").replaceAll(/([ab])\/NAME/g, '"$1/x\\nU y"');
      const patch = added("before") + named;
      for (const mode of [{}, { index: true }, { threeWay: true }]) {
        const was = everything();
        const out = await call(gitApplyPatch, { patch, ...mode });
        expect(out.applied).toBe(false);
        expect(out.conflicted).toBeUndefined();
        expect(everything()).toEqual(was);
      }
    }, 20_000);

    /** A link whose text is not UTF-8. */
    const NOT_TEXT = Buffer.from([0x64, 0xff]);

    test("what else a directory holds is no reason to refuse a patch with a link", async () => {
      mkdirSync(join(repo, "d"));
      writeFileSync(join(repo, "d", "k"), "k\n");
      symlinkSync(NOT_TEXT, join(repo, "d", "beside"));
      const patch = removed("d/k", "k") + linkPatch("n", "src");
      expect((await call(gitApplyPatch, { patch })).applied).toBe(true);
    });

    test("a name beyond a symbolic link is refused in every mode", async () => {
      const elsewhere = outsideForLinks();
      const patch = added("d/x") + added("src/x");
      const modes = [{}, { index: true }, { threeWay: true }];
      const eachRefused = async (): Promise<void> => {
        const was = everything();
        for (const mode of modes) {
          for (const check of [true, false]) {
            const out = await call(gitApplyPatch, { patch, check, ...mode });
            expect(out).toMatchObject({ applied: false, wouldApply: false });
            expect(out.reason).toContain("is beyond a symbolic link");
            expect(readdirSync(elsewhere)).toEqual([]);
            expect(everything()).toEqual(was);
          }
        }
      };
      symlinkSync(elsewhere, join(repo, "d"));
      await eachRefused();
      rmSync(join(repo, "d"));
      mkdirSync(join(repo, "d"));
      writeFileSync(join(repo, "d", "k"), "k\n");
      commitAll(repo, "a directory", D3);
      rmSync(join(repo, "d"), { recursive: true });
      symlinkSync(elsewhere, join(repo, "d"));
      await eachRefused();
    }, 60_000);

    test("a name beyond a symbolic link is refused, whatever the patch does with the link", async () => {
      const elsewhere = outsideForLinks();
      const theirs = join(elsewhere, "x");
      writeFileSync(theirs, "theirs\n");
      const above = [
        () => [
          removed("d", elsewhere, "120000"),
          renamed("d", "e"),
          retargeted("d", elsewhere, "src"),
        ],
        () => linkOnto("there"),
      ];
      const eachRefused = async (sections: readonly string[]): Promise<void> => {
        const was = everything();
        for (const section of sections) {
          for (const patch of [added("d/x") + section, section + added("d/x")]) {
            for (const mode of [{}, { index: true }, { threeWay: true }]) {
              for (const check of [true, false]) {
                const out = await call(gitApplyPatch, { patch, check, ...mode });
                expect(out).toMatchObject({ applied: false, wouldApply: false });
                expect(out.reason).toContain("is beyond a symbolic link");
                expect(out.reason).toContain("take the link away first");
              }
            }
          }
        }
        expect(readdirSync(elsewhere)).toEqual(["x"]);
        expect(readFileSync(theirs, "utf8")).toBe("theirs\n");
        expect(everything()).toEqual(was);
      };
      symlinkSync(elsewhere, join(repo, "d"));
      for (const sections of above) await eachRefused(sections());
      rmSync(join(repo, "d"));
      writeFileSync(join(repo, "d"), "a plain file\n");
      commitAll(repo, "a plain file", D3);
      rmSync(join(repo, "d"));
      symlinkSync(elsewhere, join(repo, "d"));
      await eachRefused(linkOnto("there"));
      // Each patch is sent in three modes, checked and applied.
    }, 120_000);

    test("a link that git cannot take away counts as there", async () => {
      // Nothing keeps an administrator from it.
      if (process.platform === "win32" || process.getuid?.() === 0) return;
      const elsewhere = outsideForLinks();
      const at = join(repo, "ro", "d");
      mkdirSync(join(repo, "ro"));
      const ways: ReadonlyArray<readonly [() => Promise<void>, () => Promise<void>]> = [
        [
          async () => chmodSync(join(repo, "ro"), 0o555),
          async () => chmodSync(join(repo, "ro"), 0o755),
        ],
        ...(process.platform === "darwin"
          ? [
              [
                async () => void (await Bun.spawn(["chflags", "-h", "uchg", at]).exited),
                async () => void (await Bun.spawn(["chflags", "-h", "nouchg", at]).exited),
              ] as const,
            ]
          : []),
      ];
      const l = linkPatch("l", "ro/d/../../beside");
      for (const [hold, release] of ways) {
        for (const [text, patch, words] of [
          [
            "..",
            removed("ro/d", "..", "120000") + added("ro/d/x") + l,
            "is beyond a symbolic link",
          ],
          [
            elsewhere,
            removed("ro/d", elsewhere, "120000") + added("ro/d/x"),
            "is beyond a symbolic link",
          ],
          ["..", l + retargeted("ro/d", "..", "../src"), "cannot be looked up"],
          ["..", l + removed("ro/d", "..", "120000"), "cannot be looked up"],
        ] as const) {
          symlinkSync(text, at);
          await hold();
          try {
            const was = everything();
            for (const check of [true, false]) {
              const out = await call(gitApplyPatch, { patch, check });
              expect(out).toMatchObject({ applied: false, wouldApply: false });
              expect(out.reason).toContain(words);
              expect(everything()).toEqual(was);
              expect(readdirSync(elsewhere)).toEqual([]);
            }
          } finally {
            await release();
          }
          rmSync(at);
        }
      }
    }, 60_000);

    test("a file or a directory that a patch puts a link in place of counts as there", async () => {
      const at = join(repo, "ro", "d");
      mkdirSync(at, { recursive: true });
      // Through the directory this leads out of the workspace; through the new link it stays inside.
      symlinkSync(".", join(repo, "up"));
      const swap = linkPatch("ro/d", "../src/deep/er");
      mkdirSync(join(repo, "src", "deep", "er"), { recursive: true });
      const l = linkPatch("l", "up/ro/d/../../../../beside");
      const isRefused = async (put: string): Promise<void> => {
        for (const patch of [l + put, put + l]) {
          const was = everything();
          const reason = await refusedWhole(patch, ["l"]);
          expect(reason).toContain("symbolic link (l)");
          expect(reason).toContain("puts in place of a file or a directory");
          expect(everything()).toEqual(was);
        }
      };
      const isRefusedHowever = async (put: string): Promise<void> => {
        await isRefused(put);
        // Nothing keeps an administrator from it.
        if (process.platform === "win32" || process.getuid?.() === 0) return;
        chmodSync(join(repo, "ro"), 0o555);
        try {
          await isRefused(put);
        } finally {
          chmodSync(join(repo, "ro"), 0o755);
        }
      };
      await isRefusedHowever(swap);
      expect((await call(gitApplyPatch, { patch: swap })).applied).toBe(true);
      expect(readlinkSync(at)).toBe("../src/deep/er");
      rmSync(at);
      writeFileSync(at, "z\n");
      const instead = removed("ro/d", "z") + swap;
      await isRefusedHowever(instead);
      expect((await call(gitApplyPatch, { patch: instead })).applied).toBe(true);
      expect(readlinkSync(at)).toBe("../src/deep/er");
    }, 60_000);

    test("a patch with a link that names one entry of the disk in two spellings is refused", async () => {
      const root = join(repo, ".crewhaus", "run");
      mkdirSync(root, { recursive: true });
      for (const [a, b] of [
        ["c", "C"],
        ["\u00e9", "e\u0301"],
        ["c", "c\u200d"],
      ] as const) {
        const patch = linkPatch(a, ".") + added(`${b}/.crewhaus/run/x`);
        for (const mode of [{}, { index: true }, { threeWay: true }]) {
          const input = { cwd: "repo", patch, check: true, ...mode };
          const ctx = { bridge: { protectedRoots: [root] } };
          const checked = JSON.parse(String(await gitApplyPatch.execute(input, ctx)));
          expect(checked.wouldApply).toBe(!oneOnDisk(a, b));
          if (checked.wouldApply) continue;
          const real = { ...input, check: false };
          const out = JSON.parse(String(await gitApplyPatch.execute(real, ctx)));
          expect(out.applied).toBe(false);
          expect(out.reason).toContain("Spell each path one way");
          expect(lstatExists(join(repo, a))).toBe(false);
        }
        expect(readdirSync(root)).toEqual([]);
      }
    }, 60_000);

    test("a name that is not UTF-8 is refused", async () => {
      const patch = added("NAME").replaceAll(/([ab])\/NAME/g, '"$1/n\\377"');
      expect(await refusedWhole(patch, [])).toContain("a name in it is not UTF-8");
      expect(git(["status", "--porcelain"], repo).stdout).toBe("");
    });

    /** Run `body` with the system's temporary folder at `dir`. */
    const withTemporary = async <T>(dir: string, body: () => Promise<T>): Promise<T> => {
      const saved = process.env["TMPDIR"];
      process.env["TMPDIR"] = dir;
      try {
        return await body();
      } finally {
        if (saved === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
        else process.env["TMPDIR"] = saved;
      }
    };

    test("trying a patch leaves nothing behind, in the repository or the temporary folder", async () => {
      const lines = (third: string): string => `1\n2\n${third}\n4\n5\n`;
      writeFileSync(join(repo, "f"), lines("3"));
      commitAll(repo, "five lines", D3);
      writeFileSync(join(repo, "f"), lines("X"));
      const change = git(["diff"], repo).stdout;
      git(["checkout", "-q", "--", "f"], repo);
      const ran = join(outsideForLinks(), "ran");
      const own = outsideForLinks();
      await withTemporary(own, async () => {
        const out = change + linkPatch("n", "../../beside");
        const fine = change + linkPatch("n", "src");
        const refusedUnchanged = async (mode: Record<string, unknown>): Promise<void> => {
          const was = everything();
          const said = await call(gitApplyPatch, { patch: out, ...mode });
          expect(said.reason).toContain("symbolic link (n)");
          expect(everything()).toEqual(was);
          expect(existsSync(ran)).toBe(false);
          expect(readdirSync(own)).toEqual([]);
        };
        git(["config", "rerere.enabled", "true"], repo);
        mkdirSync(join(repo, ".git", "rr-cache"), { recursive: true });
        git(["config", "core.splitIndex", "true"], repo);
        git(["update-index", "--split-index"], repo);
        mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
        const hook = join(repo, ".git", "hooks", "post-index-change");
        writeFileSync(hook, `#!/bin/sh\necho ran > '${ran}'\n`, { mode: 0o755 });
        for (const mode of [{}, { index: true }, { threeWay: true }]) await refusedUnchanged(mode);
        rmSync(hook);
        // The same change where the file has another one: a merge with a conflict.
        writeFileSync(join(repo, "f"), lines("Y"));
        commitAll(repo, "another third line", D3);
        await refusedUnchanged({ threeWay: true });
        git(["reset", "-q", "--hard", "HEAD~1"], repo);
        // Applied, and one that could not be tried.
        expect((await call(gitApplyPatch, { patch: fine, index: true })).applied).toBe(true);
        expect(readdirSync(own)).toEqual([]);
        symlinkSync(NOT_TEXT, join(repo, "odd"));
        const reason = await refusedWhole(renamed("odd", "odd2"), ["odd2"]);
        expect(reason).toContain("tried in a temporary folder");
        expect(readdirSync(own)).toEqual([]);
      });
    }, 60_000);

    test("what is copied to try a patch goes too when the program is asked to stop", async () => {
      // The clean-up on a signal is for systems that have them.
      if (process.platform === "win32") return;
      const own = outsideForLinks();
      const [started, go] = [join(own, "started"), join(own, "go")];
      const temporary = join(own, "temporary");
      mkdirSync(temporary);
      // Writes nothing back until it is let go, and gives up by itself.
      const slow = `touch '${started}'; i=0; while [ ! -e '${go}' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; cat`;
      git(["config", "filter.slow.smudge", slow], repo);
      writeFileSync(join(repo, ".gitattributes"), "new filter=slow\n");
      const patch = join(own, "patch");
      writeFileSync(patch, renamed("README.md", "moved") + added("new") + linkPatch("n", "src"));
      const program = [
        `import { gitApplyPatch } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};`,
        `const patch = await Bun.file(${JSON.stringify(patch)}).text();`,
        'await gitApplyPatch.execute({ cwd: "repo", patch, check: true });',
      ].join("\n");
      const script = join(own, "program.ts");
      writeFileSync(script, program);
      const host = Bun.spawn([process.execPath, script], {
        cwd: workspace,
        env: { ...process.env, TMPDIR: temporary },
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const until = performance.now() + 25_000;
        while (!existsSync(started)) {
          if (host.exitCode !== null) throw new Error("the program ended before the filter ran");
          if (performance.now() > until) throw new Error("the filter never ran");
          await Bun.sleep(20);
        }
        const tried = readdirSync(temporary).filter((name) => name.startsWith("crewhaus-patch-"));
        expect(tried).toHaveLength(1);
        expect(existsSync(join(temporary, tried[0] as string, "after"))).toBe(true);
        host.kill("SIGTERM");
        await host.exited;
        expect(host.signalCode).toBe("SIGTERM");
        expect(readdirSync(temporary)).toEqual([]);
      } finally {
        host.kill("SIGKILL");
        writeFileSync(go, "");
      }
    }, 60_000);

    test("copying what a patch names leaves room for other work, and ends when the call is stopped", async () => {
      const count = 900;
      const names = Array.from({ length: count }, (_, i) => `many/${i}`);
      mkdirSync(join(repo, "many"));
      for (const name of names) writeFileSync(join(repo, name), "x");
      /** How many turns other work gets during `body`, whose signal is stopped at turn `stopAt`. */
      const turnsIn = async (
        body: (signal: AbortSignal) => Promise<void>,
        stopAt = Number.POSITIVE_INFINITY,
      ): Promise<number> => {
        const stop = new AbortController();
        let turns = 0;
        const turn = (): void => {
          turns += 1;
          if (turns === stopAt) stop.abort();
          else next = setImmediate(turn);
        };
        let next = setImmediate(turn);
        try {
          await body(stop.signal);
        } finally {
          clearImmediate(next);
        }
        return turns;
      };
      const copied = async (stopAt?: number): Promise<{ turns: number; files: number }> => {
        const trial = new PatchTrial(repo);
        try {
          const turns = await turnsIn((signal) => trial.copy(names, signal), stopAt);
          const at = join(trial.folder, "after", "many");
          return { turns, files: existsSync(at) ? readdirSync(at).length : 0 };
        } finally {
          await trial.remove();
        }
      };
      const whole = await copied();
      expect(whole.files).toBe(count);
      // The names are noted in the first half of the turns, and the files copied in the second.
      const part = await copied(Math.floor(whole.turns * 0.75));
      expect(part.files).toBeGreaterThan(0);
      expect(part.files).toBeLessThan(count);

      // A long way counts by its steps, also where they are known by now and no file is there.
      const deep = Array.from({ length: 40 }, (_, i) => `${"no/".repeat(400)}${i}`);
      const noted = async (stopAt?: number): Promise<number> => {
        const trial = new PatchTrial(repo, { limits: { entries: 420 } });
        try {
          return await turnsIn((signal) => trial.copy(deep, signal), stopAt);
        } finally {
          await trial.remove();
        }
      };
      expect(await noted(10)).toBe(10);
      // Gone on with, they are too many for this limit.
      await expect(noted()).rejects.toThrow("too many files");

      // So does looking the names up before there is a trial.
      mkdirSync(join(repo, "way", "x/".repeat(100)), { recursive: true });
      const below = Array.from({ length: 40 }, (_, i) => `way/${"x/".repeat(100)}${i}`);
      let found: unknown;
      const looks: ReadonlyArray<readonly [(signal: AbortSignal) => Promise<unknown>, unknown]> = [
        [(signal) => nameBeyondLink(repo, [...below, "l/x"], new Turns(signal)), "l/x"],
        [async (signal) => (await linkNamed(repo, [...names, "l"], new Turns(signal)))?.name, "l"],
      ];
      symlinkSync("src", join(repo, "l"));
      for (const [look, answer] of looks) {
        const turns = await turnsIn(async (signal) => {
          found = await look(signal);
        });
        expect(turns).toBeGreaterThan(3);
        expect(found).toBe(answer);
      }
      expect(await linkNamed(repo, ["README.md", "l"], new Turns())).toEqual({
        name: "l",
        known: true,
      });
      expect(await linkNamed(repo, ["README.md", "none"], new Turns())).toBeUndefined();
      // A stopped look says nothing of a link beyond which a name lies, nor that no name is one.
      const stopped = () => new Turns(AbortSignal.abort());
      expect(await nameBeyondLink(repo, ["l/x"], stopped())).toBeUndefined();
      expect(await linkNamed(repo, ["README.md"], stopped())).toEqual({
        name: "README.md",
        known: false,
      });
    }, 20_000);

    test("a patch with a link applies to a file the index is told not to look at", async () => {
      const readme = "--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,2 @@\n hello\n-world\n+there\n";
      const patch = readme + linkPatch("n", "src");
      for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
        git(["update-index", flag, "README.md"], repo);
        expect((await call(gitApplyPatch, { patch, index: true })).applied).toBe(true);
        expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nthere\n");
        git(["reset", "-q", "--hard"], repo);
        git(["update-index", "--no-assume-unchanged", "--no-skip-worktree", "README.md"], repo);
        git(["checkout", "-q", "-f", "HEAD", "--", "."], repo);
      }
      // An executable file is copied as one.
      writeFileSync(join(repo, "tool.sh"), "one\n", { mode: 0o755 });
      commitAll(repo, "a program", D3);
      const program = "--- a/tool.sh\n+++ b/tool.sh\n@@ -1 +1 @@\n-one\n+two\n";
      const both = { patch: program + linkPatch("n", "src"), index: true };
      expect((await call(gitApplyPatch, both)).applied).toBe(true);
    }, 20_000);

    test("a link's text is what git writes, also with settings that are named by a relative path", async () => {
      const patch = linkPatch("sub/l", "../src/../.. ");
      mkdirSync(join(repo, "sub"));
      writeFileSync(join(repo, "attrs"), "l whitespace=trailing-space\n");
      git(["config", "core.whitespace", "-trailing-space"], repo);
      git(["config", "apply.whitespace", "fix"], repo);
      expect((await call(gitApplyPatch, { patch, check: true })).wouldApply).toBe(true);
      git(["config", "core.attributesFile", "attrs"], repo);
      for (const cwd of ["repo", "repo/sub"]) {
        const reason = await refusedWhole(linkPatch("sub/l", "../../.. "), ["sub/l"], {}, cwd);
        expect(reason).toContain("symbolic link (sub/l)");
      }
      for (const name of ["core.attributesFile", "apply.whitespace", "core.whitespace"]) {
        git(["config", "--unset", name], repo);
      }
      writeFileSync(join(repo, "settings"), "[apply]\n\twhitespace = fix\n");
      const saved = process.env["GIT_CONFIG_GLOBAL"] as string;
      try {
        process.env["GIT_CONFIG_GLOBAL"] = "settings";
        for (const cwd of ["repo", "repo/sub"]) {
          const reason = await refusedWhole(linkPatch("sub/l", "../../.. "), ["sub/l"], {}, cwd);
          expect(reason).toContain("symbolic link (sub/l)");
        }
      } finally {
        process.env["GIT_CONFIG_GLOBAL"] = saved;
      }
    }, 30_000);

    test("a patch that leaves a link is refused where a directory's .gitattributes is a link itself", async () => {
      mkdirSync(join(repo, "sub"));
      writeFileSync(join(repo, "attrs"), "l whitespace=trailing-space\n");
      const patch = linkPatch("sub/l", "../src");
      for (const [at, to] of [
        [".gitattributes", "attrs"],
        ["sub/.gitattributes", "../attrs"],
      ] as const) {
        symlinkSync(to, join(repo, at));
        const reason = await refusedWhole(patch, ["sub/l"]);
        expect(reason).toContain(`'${at}' is a symbolic link itself`);
        expect(reason).toContain("Take that link away or make it an ordinary file first");
        // It says nothing about a patch without a link, or one elsewhere.
        expect((await call(gitApplyPatch, { patch: added("sub/f"), check: true })).wouldApply).toBe(
          true,
        );
        // Nor about one that leaves no link, so the way the reason names is open.
        const gone = removed(at, to, "120000");
        expect(await refusedWhole(gone + patch, ["sub/l"])).toContain("is a symbolic link itself");
        for (const change of [gone + added(at), gone]) {
          rmSync(join(repo, at));
          symlinkSync(to, join(repo, at));
          for (const check of [true, false]) {
            expect(await call(gitApplyPatch, { patch: change, check })).toMatchObject({
              applied: !check,
              wouldApply: true,
            });
          }
          expect(lstatExists(join(repo, at))).toBe(change !== gone);
        }
      }
      symlinkSync("attrs", join(repo, "src", ".gitattributes"));
      expect((await call(gitApplyPatch, { patch })).applied).toBe(true);
    }, 20_000);

    test("a patch without links is not tried first, and answers as git does", async () => {
      // No temporary folder can be made there.
      const apply = (patch: string, mode: Record<string, unknown> = {}) =>
        withTemporary(join(workspace, "missing"), () => call(gitApplyPatch, { patch, ...mode }));
      // Control: a patch with a link is tried first, and here it can't be.
      const linked = await apply(linkPatch("n", "src"));
      expect(linked).toMatchObject({ applied: false, wouldApply: false });
      expect(linked.reason).toContain(
        "it makes, changes or takes away a symbolic link, so it is tried in a temporary folder first",
      );

      writeFileSync(join(repo, "crlf"), "one\r\ntwo\r\n");
      const crlf = "--- a/crlf\n+++ b/crlf\n@@ -1,2 +1,2 @@\n one\r\n-two\r\n+three\r\n";
      expect((await apply(crlf)).applied).toBe(true);
      expect(readFileSync(join(repo, "crlf"), "utf8")).toBe("one\r\nthree\r\n");
      const moved = renamed("src/app.ts", "app.ts") + added("new/file");
      for (const mode of [{}, { index: true }]) {
        expect((await apply(moved, mode)).applied).toBe(true);
        expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const a = 1;\n");
        expect(existsSync(join(repo, "src/app.ts"))).toBe(false);
        git(["reset", "-q", "--hard"], repo);
        git(["clean", "-qfd"], repo);
      }
      // Nor is a patch without git's own headers, whatever it makes and takes away.
      mkdirSync(join(repo, "d"));
      for (const name of ["d/k", "f"]) writeFileSync(join(repo, name), `${name}\n`);
      commitAll(repo, "a directory and a file", D3);
      const bare = (patch: string): string => patch.replace(/^(?:diff|new|deleted) .*\n/gm, "");
      const swap = bare(removed("d/k", "d/k") + added("d") + removed("f", "f") + added("f/x"));
      expect(swap).not.toContain("mode");
      for (const mode of [{}, { index: true }, { threeWay: true }]) {
        expect((await apply(swap, mode)).applied).toBe(true);
        expect(readFileSync(join(repo, "f", "x"), "utf8")).toBe("x\n");
        git(["reset", "-q", "--hard"], repo);
        git(["clean", "-qfd"], repo);
      }
      // What git's own check refuses isn't tried either.
      const wrong = await apply(removed("README.md", "nope") + linkPatch("n", "../../beside"));
      expect(wrong.applied).toBe(false);
      expect(wrong.reason).toContain("patch does not apply");
    }, 20_000);

    test("a patch that has nothing to do with a link gets git's own answer in every mode", async () => {
      const list = (third = "l3", sixth = "l6"): void =>
        writeFileSync(
          join(repo, "list"),
          `l1\nl2\n${third}\nl4\nl5\n${sixth}\nl7\nl8\nl9\nl10\nl11\nl12\n`,
        );
      const put = (name: string, text = "same\n"): void => {
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        writeFileSync(join(repo, name), text);
      };
      const take = (name: string): void => rmSync(join(repo, name), { recursive: true });
      /** A repository of its own at `name`, which the one around it records as a submodule. */
      const submodule = (name: string): void => {
        mkdirSync(join(repo, name));
        initRepo(join(repo, name));
        writeFileSync(join(repo, name, "f"), "f\n");
        commitAll(join(repo, name), "of its own", D3);
      };
      const file = [() => put("n"), () => take("n")] as const;
      const folder = [() => put("n/k"), () => take("n")] as const;
      const nested = [() => submodule("n"), () => take("n")] as const;
      const change = (from: typeof file, to: typeof file) =>
        [
          from[0],
          () => {
            from[1]();
            to[0]();
          },
        ] as const;
      const letterCase = "a name that changes only in letter case";
      const cases: Readonly<Record<string, readonly [() => void, () => void]>> = {
        "a file that becomes a directory": change(file, folder),
        "a directory that becomes a file": change(folder, file),
        "a directory that becomes a submodule": change(folder, nested),
        "a submodule that becomes a directory": change(nested, folder),
        "a file that becomes a submodule": change(file, nested),
        "beside a .gitattributes that is a link": [
          () => {
            put("n/attrs", "*.png binary\n");
            symlinkSync("n/attrs", join(repo, ".gitattributes"));
            symlinkSync("attrs", join(repo, "n", ".gitattributes"));
          },
          () => put("n/k"),
        ],
        [letterCase]: [
          () => put("big"),
          () => {
            git(["mv", "-f", "big", "Big"], repo);
          },
        ],
        "a large file that moves": [
          () => {
            put("large", "");
            truncateSync(join(repo, "large"), 64 * 1024 * 1024 + 1);
          },
          () => renameSync(join(repo, "large"), join(repo, "larger")),
        ],
      };
      const start = git(["rev-parse", "HEAD"], repo).stdout.trim();
      const back = (to: string): void => {
        git(["reset", "-q", "--hard", to], repo);
        git(["clean", "-qffdx"], repo);
      };
      /** What the index holds, then the names on the disk with what git makes of them. */
      const state = (): string => {
        const index = git(["ls-files", "-s"], repo).stdout;
        git(["add", "-A"], repo);
        return `${index}${git(["ls-files", "-s"], repo).stdout}`;
      };
      const applied: string[] = [];
      for (const [how, [before, after]] of Object.entries(cases)) {
        back(start);
        list();
        before();
        commitAll(repo, "before", D3);
        const from = git(["rev-parse", "HEAD"], repo).stdout.trim();
        after();
        list("l3", "L6");
        commitAll(repo, "after", D3);
        const patch = git(["diff", "--full-index", "-M", from, "HEAD"], repo).stdout;
        for (const drifted of [false, true]) {
          back(from);
          if (drifted) {
            list("three");
            commitAll(repo, "drifted", D3);
          }
          const base = git(["rev-parse", "HEAD"], repo).stdout.trim();
          for (const mode of [[], ["--index"], ["--3way"]]) {
            const args = ["-c", "core.hooksPath=/dev/null", "apply", ...mode, "-"];
            back(base);
            const ran = Bun.spawn(["git", ...args], {
              cwd: repo,
              env: process.env,
              stdin: new Blob([patch]),
              stderr: "ignore",
            });
            const own = { how, drifted, mode, applied: (await ran.exited) === 0, state: state() };
            back(base);
            const input = {
              patch,
              ...(mode[0] === "--index" ? { index: true } : {}),
              ...(mode[0] === "--3way" ? { threeWay: true } : {}),
            };
            // No temporary folder can be made there, so none of them is tried first.
            const said = await withTemporary(join(workspace, "missing"), () =>
              call(gitApplyPatch, input),
            );
            expect({ how, drifted, mode, applied: said.applied, state: state() }).toEqual(own);
            if (said.applied) applied.push(how);
            else expect(said.reason).toContain("GitApplyPatch failed (git exit");
          }
        }
      }
      // Each applies in every mode as it is, and by a merge where the list has moved on. Whether
      // git changes only the letter case of a name depends on the disk and on the mode.
      for (const how of Object.keys(cases)) {
        const count = applied.filter((one) => one === how).length;
        if (how !== letterCase) expect({ how, count }).toEqual({ how, count: 4 });
      }
      // It makes some fifty repositories' worth of states with git.
    }, 240_000);

    test("a link that only the index holds is one the patch has to do with", async () => {
      committedLink("m", "src");
      committedLink("d", "src");
      committedLink("src/m", "app.ts");
      writeFileSync(join(repo, "f"), "f\n");
      commitAll(repo, "a file", D3);
      for (const name of ["m", "d", "src/m"]) rmSync(join(repo, name));
      mkdirSync(join(repo, "d"));
      const was = everything();
      const changed = `diff --git a/m b/m\nindex 1111111..2222222 120000\n${retargeted("m", "src", "../../beside")}`;
      const edited = "--- a/m\n+++ b/m\n@@ -1 +1 @@\n-src\n+x\n";
      for (const mode of [{ index: true }, { threeWay: true }]) {
        const asked = (patch: string) => call(gitApplyPatch, { patch, check: true, ...mode });
        // git puts back what is missing on the disk, in the folder where the patch is tried.
        expect((await asked(changed)).reason).toContain("symbolic link (m)");
        expect((await asked(edited + added("m/x"))).reason).toContain(
          "'m' is a symbolic link in the index, and 'm/x' in it lies below 'm'",
        );
        // The same for a folder above a name.
        expect((await asked(added("d/x") + added("d/x/y"))).reason).toContain(
          "'d' is a symbolic link in the index, and",
        );
        expect(everything()).toEqual(was);
      }
      // Its names are read from the repository's top, wherever the call runs.
      const low = `diff --git a/src/m b/src/m\n${edited.replaceAll("/m", "/src/m")}${added("src/m/x")}`;
      const input = { cwd: "repo/src", patch: low, check: true, index: true };
      expect((await call(gitApplyPatch, input)).reason).toContain(
        "'src/m' is a symbolic link in the index, and",
      );
      // An index that git did not list to its end may hold such a link.
      const opened = await openRepo("GitApplyPatch", { cwd: "repo" });
      if (!opened.ok) throw new Error(opened.message);
      const { value } = opened;
      for (const cut of [{ truncated: true }, { code: 1 }]) {
        const names = new Set(["n", "n/x"]);
        const said = await patchLinks(
          {
            ...value,
            run: async (args, given) => ({
              ...(await value.run(args, given)),
              ...(args[0] === "ls-files" ? cut : {}),
            }),
          },
          {
            patch: added("n") + added("n/x"),
            names,
            written: names,
            summary: "",
            strip: [],
            index: true,
            threeWay: false,
            preflight: await value.run(["version"]),
            ownCheck: () => value.run(["version"]),
          },
        );
        expect(JSON.stringify(said)).toContain("the index could not be read whole");
      }
      // Without the index nothing asks it.
      const swap = removed("f", "f") + added("f/x");
      expect((await call(gitApplyPatch, { patch: added("d/x") + swap })).applied).toBe(true);

      const above = onTheWayTo(["a/b", "a-b/c", "d", "\u00e9/x"]);
      for (const path of ["a", "a/b", "a-b", "a-b/c", "d", "\u00e9"])
        expect(above(path)).toBe(true);
      for (const path of ["", "a/b/c", "a/", "a-", "b", "d/x", "e", "\u00e9/y", "\u00ea"]) {
        expect({ path, above: above(path) }).toEqual({ path, above: false });
      }
    }, 30_000);

    test("a type that a patch gives an entry only in part makes no link", async () => {
      // git takes an entry's type from what is there here, so such a patch is git's to refuse.
      const list = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
      writeFileSync(join(repo, "f"), list);
      commitAll(repo, "nine lines", D3);
      const hunk = "--- a/f\n+++ b/f\n@@ -6,4 +6,4 @@\n 6\n 7\n-8\n+../../beside\n 9\n";
      const oid = git(["rev-parse", "HEAD:f"], repo).stdout.trim();
      for (const drifted of [false, true]) {
        if (drifted) {
          writeFileSync(join(repo, "f"), list.replace("6", "six"));
          commitAll(repo, "drifted", D3);
        }
        for (const head of [
          "new mode 120000\n",
          "old mode 100644\nnew mode 120000\n",
          `index ${oid}..${"1".repeat(40)} 120000\n`,
          `new mode 120000\nindex ${oid}..${"1".repeat(40)}\n`,
        ]) {
          for (const mode of [{}, { index: true }, { threeWay: true }]) {
            const patch = `diff --git a/f b/f\n${head}${hunk}`;
            expect((await call(gitApplyPatch, { patch, ...mode })).applied).toBe(false);
            expect(lstatSync(join(repo, "f")).isFile()).toBe(true);
          }
        }
      }
    }, 30_000);

    describe("each type in a patch is held against the disk", () => {
      /** The file `f` holds `text`, and the repository says that its disk keeps no executable bit. */
      const setUp = (text: string): void => {
        writeFileSync(join(repo, "f"), "src\n");
        writeFileSync(join(repo, "g"), text);
        commitAll(repo, "two files", D3);
        git(["config", "core.fileMode", "false"], repo);
      };
      const ids = "1111111..2222222";
      const index = `index ${ids} 120000\n`;
      const modes = "old mode 120000\nnew mode 120000\n";
      const hunk = (from: string, to: string, text: string): string =>
        `--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-src\n+${text}\n\\ No newline at end of file\n`;
      const moving = (kind: string, from: string, to: string): string =>
        `similarity index 50%\n${kind} from ${from}\n${kind} to ${to}\n`;
      /** Every way to write it, with the place the link is at. */
      const forms: ReadonlyArray<readonly [string, string, (text: string) => string]> = [
        ["index line", "f", (text) => `diff --git a/f b/f\n${index}${hunk("f", "f", text)}`],
        ["mode lines", "f", (text) => `diff --git a/f b/f\n${modes}${hunk("f", "f", text)}`],
        ...["rename", "copy"].flatMap((kind) =>
          [index, modes].flatMap((type): ReadonlyArray<(typeof forms)[number]> => {
            const how = `${kind}, ${type === index ? "index line" : "mode lines"}`;
            const head = (from: string): string =>
              type === index
                ? `diff --git a/${from} b/n\n${moving(kind, from, "n")}${type}`
                : `diff --git a/${from} b/n\n${type}${moving(kind, from, "n")}`;
            return [
              [how, "n", (text) => `${head("f")}${hunk("f", "n", text)}`],
              // The text is the file's own.
              [`${how}, without a hunk`, "n", () => head("g")],
            ];
          }),
        ),
      ];
      /** What git by itself says of a patch, from a version that goes by the patch or from another. */
      const takenByGit = (patch: string): boolean => {
        const at = join(workspace, "patch");
        writeFileSync(at, patch);
        const { code } = git(["apply", "--check", at], repo);
        rmSync(at);
        return code === 0;
      };

      test("a link that leads out is refused and one that stays inside applies", async () => {
        const start = git(["rev-parse", "HEAD"], repo).stdout.trim();
        for (const [how, at, patch] of forms) {
          for (const text of ["../../beside", "README.md"]) {
            git(["reset", "-q", "--hard", start], repo);
            git(["clean", "-qfd"], repo);
            setUp(text);
            const written = patch(text);
            const taken = takenByGit(written);
            const was = everything();
            if (text === "README.md") {
              const said = await call(gitApplyPatch, { patch: written, check: true });
              expect({ how, would: said.wouldApply === true }).toEqual({ how, would: taken });
              expect(everything()).toEqual(was);
              const done = await call(gitApplyPatch, { patch: written });
              expect({ how, applied: done.applied }).toEqual({ how, applied: taken });
              if (taken) expect(readlinkSync(join(repo, at))).toBe(text);
              continue;
            }
            for (const mode of [{}, { index: true }, { threeWay: true }]) {
              for (const check of [true, false]) {
                const said = await call(gitApplyPatch, { patch: written, check, ...mode });
                expect({ how, mode, applied: said.applied }).toEqual({ how, mode, applied: false });
                if (taken && Object.keys(mode).length === 0) {
                  expect(said.wouldApply).toBe(false);
                  expect(said.reason).toContain(`symbolic link (${at})`);
                }
                expect(everything()).toEqual(was);
              }
            }
          }
        }
        // It makes twenty repositories' worth of states with git.
      }, 120_000);

      test("a link into a kept place is refused as that", async () => {
        mkdirSync(join(repo, "held"));
        setUp("src\n");
        for (const [kind, words] of [
          ["credentialRoots", "credential file"],
          ["protectedRoots", "own record of the run"],
        ] as const) {
          const bridge = { [kind]: [join(repo, "held")] };
          for (const [, at, patch] of forms.slice(0, 2)) {
            const was = everything();
            const written = patch("held/x");
            const reason = await refusedWhole(written, [], bridge);
            if (takenByGit(written)) expect(reason).toContain(words);
            expect(lstatSync(join(repo, at)).isFile()).toBe(true);
            expect(everything()).toEqual(was);
          }
        }
      }, 30_000);

      test("a patch never writes below a link it makes itself", async () => {
        const elsewhere = outsideForLinks();
        setUp("src\n");
        for (const kind of ["rename", "copy"]) {
          for (const target of [elsewhere, "src"]) {
            const patch = [
              `diff --git a/f b/h\n${moving("rename", "f", "h")}${index}${hunk("f", "h", "README.md")}`,
              `diff --git a/g b/f\n${moving(kind, "g", "f")}${index}${hunk("g", "f", target)}`,
              added("f/x"),
            ].join("");
            const taken = takenByGit(patch);
            const was = everything();
            const reason = await refusedWhole(patch, ["h"]);
            if (taken) {
              expect(reason).toContain("git takes the type of an entry in it from the patch here");
              expect(reason).toContain("'f/x' in it lies below 'f'");
            }
            expect(readdirSync(elsewhere)).toEqual([]);
            expect(everything()).toEqual(was);
          }
        }
      }, 30_000);

      test("any other patch gets git's own answer, and only one that fails is checked again", async () => {
        const script = join(repo, "run.sh");
        writeFileSync(script, "one\n", { mode: 0o755 });
        setUp("src\n");
        const edit = (from: string): string =>
          `diff --git a/run.sh b/run.sh\nindex ${ids} 100644\n--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-${from}\n+two\n`;
        const bit = (name: string): string =>
          `diff --git a/${name} b/${name}\nold mode 100644\nnew mode 100755\n`;
        // No temporary folder can be made there, so none of them is tried first.
        const apply = (patch: string, mode: Record<string, unknown>) =>
          withTemporary(join(workspace, "missing"), () => call(gitApplyPatch, { patch, ...mode }));
        for (const mode of [{}, { index: true }, { threeWay: true }]) {
          for (const [name, patch] of [
            ["run.sh", edit("one")],
            ["f", bit("f")],
            ["n", renamed("f", "n")],
          ] as const) {
            expect((await apply(patch, { check: true, ...mode })).wouldApply).toBe(true);
            expect((await apply(patch, mode)).applied).toBe(true);
            expect(lstatSync(join(repo, name)).isFile()).toBe(true);
            git(["reset", "-q", "--hard"], repo);
            git(["clean", "-qfd"], repo);
          }
          const said = await apply(edit("three"), mode);
          expect(said.applied).toBe(false);
          expect(said.reason).toContain("patch does not apply");
        }

        const opened = await openRepo("GitApplyPatch", { cwd: "repo" });
        if (!opened.ok) throw new Error(opened.message);
        const { value } = opened;
        const [fine, wrong] = [await value.run(["version"]), await value.run(["no-such-command"])];
        for (const [preflight, inIndex, again] of [
          [fine, false, 0],
          [wrong, true, 0],
          [wrong, false, 1],
        ] as const) {
          let asked = 0;
          const names = new Set(["f"]);
          const said = await patchLinks(value, {
            ...{ patch: bit("f"), names, written: names, summary: "", strip: [] },
            ...{ index: inIndex, threeWay: false, preflight },
            ownCheck: async () => {
              asked += 1;
              return wrong;
            },
          });
          expect(asked).toBe(again);
          expect(said.kind).toBe(again === 0 ? "links" : "failed");
        }
      }, 60_000);
    });

    test("whatever a repository's settings, no link that a generated patch makes, changes or moves leads out", async () => {
      // A small form of a longer comparison, always with the same seed.
      const SEED = 9_113;
      const COUNT = 60;
      let state = SEED;
      const random = (): number => {
        state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
        return state / 0x7fffffff;
      };
      const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)] as T;
      const NO_NEWLINE = "\\ No newline at end of file\n";
      for (const name of ["f", "g", "sub/f"]) {
        mkdirSync(dirname(join(repo, name)), { recursive: true });
        writeFileSync(join(repo, name), "src\n");
      }
      symlinkSync("src", join(repo, "k"));
      commitAll(repo, "files and a link", D3);
      const settings: Readonly<Record<string, readonly string[]>> = {
        "core.fileMode": ["false", "false", "true"],
        "core.symlinks": ["true", "true", "true", "false"],
        "core.ignoreCase": ["true", "false"],
        "core.precomposeUnicode": ["true", "false"],
        "core.autocrlf": ["false", "false", "true", "input"],
        "apply.whitespace": ["warn", "fix"],
      };
      const texts = [
        "../../beside",
        "../../beside",
        "src",
        "README.md",
        "sub/../../../beside",
        "k/..",
      ];
      const section = (): string => {
        const from = pick(["f", "g", "sub/f", "k"]);
        const link = from === "k" ? NO_NEWLINE : "";
        const op = pick(["edit", "edit", "rename", "copy", "new"]);
        const to = op === "edit" ? from : pick(["n", "sub/n", "d/n", "f"]);
        const type = from === "k" || random() < 0.7 ? "120000" : pick(["100644", "120777"]);
        const lines = `${random() < 0.5 ? `old mode ${type}\nnew mode ${type}\n` : ""}`;
        const ids = random() < 0.7 ? `index 1111111..2222222 ${type}\n` : "";
        const [text, end] = [pick(texts), random() < 0.8 ? NO_NEWLINE : ""];
        if (op === "new") {
          return `diff --git a/${to} b/${to}\nnew file mode ${type}\n--- /dev/null\n+++ b/${to}\n@@ -0,0 +1 @@\n+${text}\n${end}`;
        }
        const moved =
          op === "edit" ? "" : `similarity index 50%\n${op} from ${from}\n${op} to ${to}\n`;
        return `diff --git a/${from} b/${to}\n${lines}${moved}${ids}--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-src\n${link}+${text}\n${end}`;
      };
      let [applied, refused] = [0, 0];
      for (let i = 0; i < COUNT; i++) {
        git(["reset", "-q", "--hard"], repo);
        git(["clean", "-qffd"], repo);
        const config = join(repo, ".git", "config");
        const own = readFileSync(config);
        const chosen = Object.entries(settings).map(([key, values]) => `${key}=${pick(values)}`);
        const lines = chosen.map((one) => `[${one.replace(".", "]\n\t").replace("=", " = ")}\n`);
        writeFileSync(config, `${own}${lines.join("")}`);
        const patch = `${section()}${random() < 0.4 ? section() : ""}${random() < 0.2 ? added(pick(["f/x", "n/x"])) : ""}`;
        const mode = pick([{}, {}, {}, { index: true }, { threeWay: true }]);
        const before = everything();
        const would = await call(gitApplyPatch, { patch, check: true, ...mode });
        const said = await call(gitApplyPatch, { patch, ...mode });
        const about = { SEED, i, chosen, mode, patch };
        expect({ ...about, outside: existsSync(join(workspace, "..", "beside")) }).toEqual({
          ...about,
          outside: false,
        });
        const after = everything();
        const out = after
          .filter((entry) => entry.includes(" -> ") && !before.includes(entry))
          .map((entry) => entry.split(" -> ") as [string, string])
          .filter(([at, text]) => relative(workspace, resolve(dirname(at), text)).startsWith(".."));
        expect({ ...about, out }).toEqual({ ...about, out: [] });
        if (said.applied) {
          applied += 1;
          expect({ ...about, would: would.wouldApply }).toEqual({ ...about, would: true });
        } else refused += 1;
        writeFileSync(config, own);
      }
      expect(applied).toBeGreaterThan(5);
      expect(refused).toBeGreaterThan(20);
      // Each round starts git some fifteen times.
    }, 120_000);

    /** What the tool's own look says about links a patch makes, with the options only tests pass. */
    const looked = async (
      links: ReadonlyArray<readonly [string, string]>,
      options: PatchLinksOptions = {},
      others: readonly string[] = [],
      summary = " create mode 120000 l\n",
    ): Promise<PatchLinks> => {
      const opened = await openRepo("GitApplyPatch", { cwd: "repo" });
      if (!opened.ok) throw new Error(opened.message);
      const preflight = {
        code: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
        args: [],
      };
      const names = new Set([...links.map(([at]) => at), ...others]);
      return patchLinks(
        opened.value,
        {
          patch: [...links.map(([at, to]) => linkPatch(at, to)), ...others.map(added)].join(""),
          names,
          written: names,
          summary,
          strip: [],
          index: false,
          threeWay: false,
          preflight,
          ownCheck: async () => preflight,
        },
        options,
      );
    };
    /** Does each of these links have an answer that is inside? */
    const passes = async (
      links: ReadonlyArray<readonly [string, string]>,
      options?: PatchLinksOptions,
      others?: readonly string[],
    ): Promise<boolean> => {
      const said = await looked(links, options, others);
      return said.kind === "links" && said.links.length > 0 && said.links.every((l) => l.inside);
    };
    const reasonOf = (said: PatchLinks): string => (said.kind === "refused" ? said.reason : "");

    test("a patch is tried first unless each mode git names is a file's or a submodule's", async () => {
      const out = [["l", "../../beside"]] as const;
      const found = async (summary: string): Promise<boolean> => {
        const said = await looked(out, {}, [], summary);
        if (said.kind !== "links") throw new Error(JSON.stringify(said));
        return said.links.some(({ path, inside }) => path === "l" && !inside);
      };
      for (const summary of [
        " create mode 120000 l\n",
        " create mode 120777 l\n",
        " create mode 5120000 l\n",
        " delete mode 120777 l\n",
        " mode change 100644 => 120777 l\n",
        " mode change 120777 => 100644\n",
        " create mode 100644 a\n rename a => b (100%)\n create mode 120777 l\n",
        " create mode 040000 l\n",
        " create mode 1x l\n",
        " create mode l\n",
        "something else\n",
      ]) {
        expect({ summary, found: await found(summary) }).toEqual({ summary, found: true });
      }
      const ordinary = [
        " create mode 100644 a\n delete mode 100755 b\n mode change 100644 => 100755 c\n",
        " rename a => b (100%)\n mode change 100644 => 100755\n copy a => 120000 (90%)\n",
        " create mode 100664  create mode 120000 x\n rewrite a (90%)\n",
        " create mode 160000 l\n delete mode 160755 m\n",
        " create a\n delete b\n",
      ];
      for (const summary of ordinary) {
        expect({ summary, found: await found(summary) }).toEqual({ summary, found: false });
      }
    }, 30_000);

    test("a patch with a link in which one name lies below another is refused before it is tried", async () => {
      const elsewhere = outsideForLinks();
      mkdirSync(join(repo, "dir"));
      writeFileSync(join(repo, "dir", "k"), "k\n");
      const was = everything();
      // Also with names that sort between the two as text, and where the upper one is a file.
      for (const [link, others] of [
        ["d", ["d/x"]],
        ["d", ["d.txt", "d-1", "d/a/b", "d0"]],
        ["a/b", ["a/b/c/x"]],
        ["n", ["f", "f/x"]],
        ["dir", ["dir/x"]],
        ["n/x", ["n"]],
      ] as const) {
        const links = [[link, elsewhere]] as const;
        for (const options of [{}, { anotherDisk: true }]) {
          const reason = reasonOf(await looked(links, options, others));
          expect(reason).toContain("another name in it");
          expect(reason).toContain("patches of their own");
        }
        expect(readdirSync(elsewhere)).toEqual([]);
        expect(everything()).toEqual(was);
      }
      expect(nameBelowName(["d", "d.txt", "d-1", "d/a/b", "d0"])).toEqual({
        name: "d/a/b",
        above: "d",
      });
      expect(nameBelowName(["d", "d.txt", "d-1", "dd/a", "a/d", "a/d.x/y"])).toBeUndefined();
      expect(await passes([["d", "src"]], {}, ["d.txt", "d-1", "dd/x", "a/d"])).toBe(true);
      // The tool gives the same answer, checked and applied: a directory and a link take two patches.
      const [gone, link] = [removed("dir/k", "k"), linkPatch("dir", "src")];
      expect(await refusedWhole(gone + link, [])).toContain(
        "it makes, changes or takes away a symbolic link, and 'dir/k' in it lies below 'dir'",
      );
      for (const patch of [gone, link]) {
        expect((await call(gitApplyPatch, { patch })).applied).toBe(true);
      }
      expect(readlinkSync(join(repo, "dir"))).toBe("src");
      // Also when the link is one that is there, which a patch need not say.
      const renames = renamed("dir", "e") + added("e/x");
      expect(await refusedWhole(renames, ["e"])).toContain(
        "'dir' in it is a symbolic link in the workspace, and 'e/x' in it lies below 'e'",
      );
    }, 30_000);

    test("a name longer than any path is refused, and so are names that take too much room together", async () => {
      const n = [["n", "src"]] as const;
      const steps = (count: number): string => "abc/".repeat(count);
      expect(reasonOf(await looked(n, {}, [`${steps(1023)}abcd`]))).not.toContain("longer than");
      const long = reasonOf(await looked(n, {}, [`${steps(1023)}abcde`]));
      expect(long).toContain("longer than the 4096 bytes a path can have");
      expect(reasonOf(await looked(n, {}, ["\u00e9".repeat(2049)]))).toContain("longer than");
      // Each step of a name counts with the whole way to it.
      const deep = [`${steps(30)}x`];
      const room = (30 * 31 * 4) / 2 + 200;
      expect(await passes(n, { limits: { pathChars: room } }, deep)).toBe(true);
      expect(reasonOf(await looked(n, { limits: { pathChars: room / 2 } }, deep))).toContain(
        "names too many files",
      );
    }, 20_000);

    test("what is copied to try a patch has a limit, and past it the patch is refused", async () => {
      const files = Array.from({ length: 10 }, (_, i) => `new${i}`);
      const bytes = 1_000;
      expect(await passes([["n", "src"]], { limits: { entries: 20, bytes } }, files)).toBe(true);
      const few = await looked([["n", "src"]], { limits: { entries: 5, bytes } }, files);
      expect(reasonOf(few)).toContain("names too many files, or too large ones");
      expect(reasonOf(few)).toContain("Nothing was applied. Apply it in smaller patches");
      const big = join(repo, "big");
      writeFileSync(big, "");
      truncateSync(big, 64 * 1024 * 1024 + 1);
      const moved = renamed("big", "big2");
      const reason = await refusedWhole(moved + linkPatch("n", "src"), ["big2", "n"]);
      expect(reason).toContain("too large ones");
      expect((await call(gitApplyPatch, { patch: moved })).applied).toBe(true);
    }, 20_000);

    test("a patch of many plain files is listed whole", async () => {
      const dir = "a/directory/with/quite/a/long/name";
      const patch = Array.from({ length: 13_000 }, (_, i) => added(`${dir}/${i}`)).join("");
      expect((await call(gitApplyPatch, { patch, check: true })).wouldApply).toBe(true);
      // git reads 13,000 files' worth of patch four times.
    }, 60_000);

    /** Two names that some disk holds as one. No list of these is complete, and none is needed. */
    const spellings = [
      ["y", "Y"],
      ["y", "y."],
      ["\u03ac\u0301\u0345", "\u0386\u0301\u0345"],
      ["\u10d0", "\u10a0"],
      ["y ", "y\uf028"],
      ["y.", "y\uf029"],
      ["y", "y:z"],
      ["y\uf022z", "y:z"],
      // A long name and the short one Windows may give it.
      ["longfilename", "LONGFI~1"],
      ["long name.html", "LONGNA~2.HTM"],
    ] as const;

    test("where the patch is tried on another disk, two names are two only when that is certain", async () => {
      const elsewhere = { anotherDisk: true };
      for (const pair of spellings) {
        for (const [a, b] of [pair, pair.toReversed() as [string, string]]) {
          for (const links of [
            // The name of a link, the directory it is reached through, and the one it sits in.
            [
              [a, "."],
              ["l", `${b}/README.md`],
            ],
            [
              [`${a}/k`, ".."],
              ["l", `${b}/k/README.md`],
            ],
            [
              [`${a}/k`, ".."],
              [`${b}/l`, "k/x"],
            ],
            // Two names of the patch, whatever goes through them.
            [
              [`d/${a}`, "../src"],
              [`d/${b}`, "../src"],
            ],
          ] as const) {
            expect({ links, passes: await passes(links, elsewhere) }).toEqual({
              links,
              passes: false,
            });
          }
        }
      }
      // Spelled as the one entry the patch names there it has its answer.
      for (const name of ["y", "\u03ac\u0301\u0345", "a~b", "LONGFI~1"]) {
        const alone = [`d/${name}`, ".."] as const;
        expect(await passes([alone, ["l", `d/${name}/README.md`]], elsewhere)).toBe(true);
        expect(await passes([alone, ["l", `d/${name}/../../beside`]], elsewhere)).toBe(false);
      }
      // Plain names that differ are two, and so are names in two directories.
      const plain = [
        ["y", "src"],
        ["a~b", "."],
        ["l", "a~b/README.md"],
        ["other/Y", "../README.md"],
      ] as const;
      expect(await passes(plain, elsewhere)).toBe(true);
    }, 60_000);

    test("where it is tried on the workspace's disk, the disk says which names are one", async () => {
      expect(await passes([["gr\u00f6\u00dfe.md", "README.md"]])).toBe(true);
      const two = [
        ["gr\u00f6\u00dfe/k", "../\u6700\u65b0/l"],
        ["\u6700\u65b0/l", "../README.md"],
      ] as const;
      expect(await passes(two)).toBe(true);
      for (const [a, b] of [
        ["y", "Y"],
        ["\u03ac\u0301\u0345", "\u0386\u0301\u0345"],
      ] as const) {
        const through = [
          [a, "."],
          ["l", `${b}/../../beside`],
        ] as const;
        expect(await passes(through)).toBe(!oneOnDisk(a, b));
      }
    }, 20_000);

    test("of two links at one path the one git leaves is judged, and one where something is already is not made", async () => {
      const [inside, out] = [linkPatch("p", "src"), linkPatch("p", "../../beside")];
      expect(await refusedWhole(inside + out, ["p"])).toContain("symbolic link (p)");
      expect((await call(gitApplyPatch, { patch: out + inside })).applied).toBe(true);
      expect(readlinkSync(join(repo, "p"))).toBe("src");
      symlinkSync(".", join(repo, "y"));
      expect((await call(gitApplyPatch, { patch: linkPatch("y", "src") })).applied).toBe(false);
      expect(readlinkSync(join(repo, "y"))).toBe(".");
      // git's own change of a file into a link is one.
      writeFileSync(join(repo, "swap"), "x\n");
      const change = removed("swap", "x") + linkPatch("swap", "README.md");
      expect((await call(gitApplyPatch, { patch: change })).applied).toBe(true);
      expect(readlinkSync(join(repo, "swap"))).toBe("README.md");
    }, 20_000);

    test("a link is judged where git puts it, whatever directory the call runs in", async () => {
      mkdirSync(join(repo, "sub"));
      mkdirSync(join(repo, "held"));
      const out = linkPatch("sub/l", "../../../beside");
      expect(await refusedWhole(out, ["sub/l"], undefined, "repo/sub")).toContain(
        "symbolic link (sub/l)",
      );
      const held = linkPatch("sub/l", "../held/x");
      for (const [kind, words] of [
        ["credentialRoots", "credential file"],
        ["protectedRoots", "own record of the run"],
      ] as const) {
        const bridge = { [kind]: [join(repo, "held")] };
        expect(await refusedWhole(out, ["sub/l"], bridge, "repo/sub")).toContain("(sub/l)");
        expect(await refusedWhole(held, ["sub/l"], bridge, "repo/sub")).toContain(words);
      }
      expect((await call(gitApplyPatch, { cwd: "repo/sub", patch: held })).applied).toBe(true);
      expect(readlinkSync(join(repo, "sub", "l"))).toBe("../held/x");
      // Each of these patches starts git several times, checked and applied.
    }, 20_000);

    test("a link of the patch is met by the workspace's other name too", async () => {
      // macOS opens the data volume's directories under a second path; no other system does.
      const other = join("/System/Volumes/Data", repo);
      if (!existsSync(other)) return;
      symlinkSync(other, join(repo, "again"));
      const inside = (text: string) =>
        passes([
          ["y", "."],
          ["l", text],
        ]);
      expect(await inside("again/y/../../beside")).toBe(false);
      expect(await inside("again/y/README.md")).toBe(true);
      expect(await inside("again/README.md")).toBe(true);
    }, 20_000);

    test("a link that lands in a kept place is refused as that, however its text gets there", async () => {
      mkdirSync(join(repo, "deep", "er"), { recursive: true });
      mkdirSync(join(repo, "deep", "held"));
      symlinkSync("deep/er", join(repo, "dd"));
      const root = join(repo, "deep", "held");
      const patch = linkPatch("k", "dd/../held/x");
      expect(await refusedWhole(patch, ["k"], { protectedRoots: [root] })).toContain(
        "own record of the run",
      );
      expect(await refusedWhole(patch, ["k"], { credentialRoots: [root] })).toContain(
        "credential file",
      );
      // Through a link of the same patch.
      const both = linkPatch("y", "deep/er") + linkPatch("k", "y/../held/x");
      expect(await refusedWhole(both, ["y", "k"], { protectedRoots: [root] })).toContain(
        "own record of the run",
      );
    });

    test("a changed or a moved link that lands in a kept place is refused as that", async () => {
      mkdirSync(join(repo, "held"));
      committedLink("m", "src");
      committedLink("src/deep/r", "../held/x");
      const change = `diff --git a/m b/m\nindex 1111111..2222222 120000\n${retargeted("m", "src", "held/x")}`;
      for (const [kind, words] of [
        ["credentialRoots", "credential file"],
        ["protectedRoots", "own record of the run"],
      ] as const) {
        const bridge = { [kind]: [join(repo, "held")] };
        const was = everything();
        for (const patch of [change, renamed("src/deep/r", "src/r")]) {
          expect(await refusedWhole(patch, ["src/r"], bridge)).toContain(words);
          expect(everything()).toEqual(was);
        }
      }
    }, 20_000);

    test("each reading of a link's text has to be inside, and has to have an answer", async () => {
      mkdirSync(join(repo, "deep", "er"), { recursive: true });
      symlinkSync("deep/er", join(repo, "dd"));
      // Followed it stays inside; as text alone it does not.
      expect(await refusedWhole(linkPatch("t", "dd/../../../beside"), ["t"])).toContain(
        "symbolic link (t)",
      );
      symlinkSync("round", join(repo, "round"));
      for (const [name, target] of [
        ["l", "round"],
        ["m", "m"],
      ] as const) {
        const reason = await refusedWhole(linkPatch(name, target), [name]);
        expect(reason).toContain(`symbolic link (${name})`);
        expect(reason).toContain("cannot be looked up");
      }
    });

    test("following a patch's links takes a bounded amount of work", async () => {
      type Links = ReadonlyArray<readonly [string, string]>;
      const many = (count: number, link: (i: number) => readonly [string, string]): Links =>
        Array.from({ length: count }, (_, i) => link(i));
      const within = async (links: Links, work: number): Promise<boolean> => {
        const said = await looked(links, { work });
        if (said.kind === "refused") expect(said.reason).toContain("takes too long");
        else expect(said.kind).toBe("links");
        return said.kind === "links";
      };
      const chain = many(30, (i) => [`c${i}`, `${"./".repeat(100)}c${i + 1}`]);
      expect(await passes(chain)).toBe(true);
      expect(await within(chain, 60_000)).toBe(false);

      // Links on the disk: each name on the way is a question, every time.
      const hops = 35;
      for (let i = 0; i < hops; i++) {
        symlinkSync(i + 1 < hops ? `h${i + 1}` : "src", join(repo, `h${i}`));
      }
      const through = (count: number) => many(count, (i) => [`k${i}`, "h0"]);
      const walk = hops * (64 + repo.length);
      expect(await within(through(1), 10 * walk)).toBe(true);
      expect(await within(through(60), 60 * walk)).toBe(false);
      // Where the text alone leads is looked up as well, and may be another way.
      mkdirSync(join(repo, "src", "in"), { recursive: true });
      symlinkSync("src/in", join(repo, "aside"));
      expect(
        await within(
          many(60, (i) => [`k${i}`, "aside/../h0"]),
          30 * walk,
        ),
      ).toBe(false);

      // So is each name the trial is asked about, on the way to a link and on the link's own way.
      const deep = "d/".repeat(30);
      mkdirSync(join(repo, deep), { recursive: true });
      const ask = 64 + repo.length + deep.length / 2;
      for (const [link, most] of [
        [[`${deep}l`, "x"], 45],
        [["l", `${deep}x`], 90],
      ] as const) {
        expect(await within([link], most * ask)).toBe(false);
        expect(await within([link], 400 * ask)).toBe(true);
      }
      // The first link that leads out is answer enough.
      const both = await looked(many(5, (i) => [`o${i}`, "../../beside"]));
      expect(both.kind === "links" && both.links.map(({ path }) => path)).toEqual(["o0"]);

      // What is answered counts as well as what is asked: a link on the disk can have a long text.
      symlinkSync(`none/${"x/".repeat(400)}`, join(repo, "far"));
      const far = (text: string) => many(200, (i) => [`k${i}`, text]);
      const asked = 200 * 9 * (64 + repo.length + 4);
      expect(await within(far("far"), asked + 200 * 1_000)).toBe(false);
      expect(await within(far("non"), asked)).toBe(true);

      // Past the limit the patch is refused before any place is held against the kept ones.
      const roots = { protectedRoots: [join(repo, "src")], credentialRoots: [join(repo, "src")] };
      const patchOf = (links: Links) => links.map(([at, to]) => linkPatch(at, to)).join("");
      const deeper = `${deep}${"d/".repeat(70)}`;
      mkdirSync(join(repo, deeper), { recursive: true });
      const costly = many(400, (i) => [`k${i}`, `${deeper}x`]);
      expect(await refusedWhole(patchOf(costly), ["k0"], roots)).toContain("takes too long");
      expect(await refusedWhole(patchOf(through(1)), ["k0"], roots)).toContain("credential file");
    }, 60_000);

    test("the escaping-link check honours strip, not a fixed -p1", async () => {
      // The patch header carries an extra component, so only strip 2 gives the
      // link's real path `deep/link`, from which `../../../outside` leaves the
      // workspace.
      const out = await call(gitApplyPatch, {
        cwd: "repo",
        patch: linkPatch("x/deep/link", "../../../outside"),
        strip: 2,
      });
      expect(out).toMatchObject({ applied: false, wouldApply: false });
      expect(out.reason).toContain("symbolic link (deep/link)");
      expect(existsSync(join(repo, "deep", "link"))).toBe(false);
    });
  });

  test("git's quoted path names are read back to the file they name", () => {
    expect(unquoteGitPath("plain.txt")).toBe("plain.txt");
    expect(unquoteGitPath('"tab\\tname.txt"')).toBe("tab\tname.txt");
    expect(unquoteGitPath('"say \\"hi\\".txt"')).toBe('say "hi".txt');
    expect(unquoteGitPath('"back\\\\slash"')).toBe("back\\slash");
    // An octal escape is a UTF-8 byte, whatever core.quotepath says.
    expect(unquoteGitPath('"caf\\303\\251.txt"')).toBe("café.txt");
    // Something git would never write is left as written, not guessed at.
    expect(unquoteGitPath('"odd\\q"')).toBe('"odd\\q"');
    expect(
      skippedPatchPaths("Skipped patch 'a.txt'.\nChecking patch b...\nSkipped patch 'it'.'.\n"),
    ).toEqual(["a.txt", "it'."]);
  });

  describe("a patch path outside cwd (C219)", () => {
    // git applies only what lies under the directory it runs in, skips the
    // rest in silence and exits 0. 0.7.0 read exit 0 as "applied".
    const change = (file: string, from: string, to: string): string =>
      [
        `diff --git a/${file} b/${file}`,
        `--- a/${file}`,
        `+++ b/${file}`,
        "@@ -1 +1 @@",
        `-${from}`,
        `+${to}`,
        "",
      ].join("\n");
    const outside = change("outside.txt", "one", "two");
    const inside = change("pkg/inside.txt", "alpha", "beta");
    const read = (rel: string): string => readFileSync(join(repo, rel), "utf8");

    beforeEach(() => {
      mkdirSync(join(repo, "pkg"));
      writeFileSync(join(repo, "pkg/inside.txt"), "alpha\n");
      writeFileSync(join(repo, "outside.txt"), "one\n");
      commitAll(repo, "pkg and outside", D3);
    });

    test("check: a skipped path is not 'would apply'", async () => {
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: outside, check: true });
      expect(out).toMatchObject({ applied: false, checkedOnly: true, wouldApply: false });
      expect(out.skipped).toEqual(["outside.txt"]);
      expect(out.reason).toContain('outside "pkg"');
    });

    test("apply: a skipped path is not 'applied', and nothing changes", async () => {
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: outside });
      expect(out).toMatchObject({ applied: false, wouldApply: false, skipped: ["outside.txt"] });
      expect(out.reason).toContain("Nothing was applied");
      expect(read("outside.txt")).toBe("one\n");
    });

    test("a patch half in scope is refused whole, never half-applied", async () => {
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: `${outside}${inside}` });
      expect(out).toMatchObject({ applied: false, skipped: ["outside.txt"] });
      expect(read("outside.txt")).toBe("one\n");
      expect(read("pkg/inside.txt")).toBe("alpha\n");
    });

    test("a git-header patch written relative to cwd is refused, not a silent no-op", async () => {
      // `diff --git` paths are relative to the repository root, so from
      // cwd "pkg" this names repo/inside.txt — which git skips.
      const out = await call(gitApplyPatch, {
        cwd: "repo/pkg",
        patch: change("inside.txt", "alpha", "beta"),
      });
      expect(out).toMatchObject({ applied: false, skipped: ["inside.txt"] });
      expect(read("pkg/inside.txt")).toBe("alpha\n");
    });

    test("a quoted path is reported as the file it names", async () => {
      writeFileSync(join(repo, "tab\tname.txt"), "one\n");
      commitAll(repo, "an awkward name", D3);
      const patch = [
        'diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"',
        '--- "a/tab\\tname.txt"',
        '+++ "b/tab\\tname.txt"',
        "@@ -1 +1 @@",
        "-one",
        "+two",
        "",
      ].join("\n");
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch, check: true });
      expect(out.skipped).toEqual(["tab\tname.txt"]);
    });

    test("a rename or copy whose SOURCE lies outside cwd is refused, and moves nothing", async () => {
      // git checks only a renamed file's new name against cwd, so this patch
      // was applied from "pkg" and deleted outside.txt.
      const rename = [
        "diff --git a/outside.txt b/pkg/outside.txt",
        "similarity index 100%",
        "rename from outside.txt",
        "rename to pkg/outside.txt",
        "",
      ].join("\n");
      for (const check of [true, false]) {
        const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: rename, check });
        expect(out).toMatchObject({ applied: false, wouldApply: false });
        expect(out.skipped).toEqual(["outside.txt => pkg/outside.txt"]);
        expect(out.reason).toContain('outside "pkg"');
      }
      expect(read("outside.txt")).toBe("one\n");
      expect(existsSync(join(repo, "pkg", "outside.txt"))).toBe(false);

      const copy = rename.replace("rename from", "copy from").replace("rename to", "copy to");
      const copied = await call(gitApplyPatch, { cwd: "repo/pkg", patch: copy });
      expect(copied).toMatchObject({ applied: false, skipped: ["outside.txt => pkg/outside.txt"] });
      expect(existsSync(join(repo, "pkg", "outside.txt"))).toBe(false);
    });

    test("a rename whose TARGET lies outside cwd is refused before anything runs", async () => {
      // The mirror of the case above: reversed, this patch's new name is
      // pkg/inside.txt, inside cwd, so only the forward preflight names it.
      // Without that preflight the real apply skipped it and came back as a
      // "partial" apply of a patch that changed nothing.
      const rename = [
        "diff --git a/pkg/inside.txt b/moved-out.txt",
        "similarity index 100%",
        "rename from pkg/inside.txt",
        "rename to moved-out.txt",
        "",
      ].join("\n");
      for (const check of [true, false]) {
        const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: rename, check });
        expect(out).toMatchObject({ applied: false, wouldApply: false });
        expect(out.partial).toBeUndefined();
        expect(out.skipped).toEqual(["pkg/inside.txt => moved-out.txt"]);
        expect(out.reason).toContain("Nothing was applied");
      }
      expect(read("pkg/inside.txt")).toBe("alpha\n");
      expect(existsSync(join(repo, "moved-out.txt"))).toBe(false);
    });

    test("a rename wholly inside cwd still applies from there", async () => {
      const rename = [
        "diff --git a/pkg/inside.txt b/pkg/moved.txt",
        "similarity index 100%",
        "rename from pkg/inside.txt",
        "rename to pkg/moved.txt",
        "",
      ].join("\n");
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: rename });
      expect(out).toMatchObject({ applied: true });
      expect(read("pkg/moved.txt")).toBe("alpha\n");
      expect(existsSync(join(repo, "pkg", "inside.txt"))).toBe(false);
    });

    test("from the repository root the same patch applies whole", async () => {
      const checked = await call(gitApplyPatch, { patch: `${outside}${inside}`, check: true });
      expect(checked).toMatchObject({ checkedOnly: true, wouldApply: true });
      expect(checked.skipped).toBeUndefined();
      const out = await call(gitApplyPatch, { patch: `${outside}${inside}` });
      expect(out).toMatchObject({ applied: true, wouldApply: true });
      expect(read("outside.txt")).toBe("two\n");
      expect(read("pkg/inside.txt")).toBe("beta\n");
    });

    test("a header-less patch from a subdirectory still applies there", async () => {
      // Without `diff --git`, git reads the paths relative to cwd.
      const plain = ["--- a/inside.txt", "+++ b/inside.txt", "@@ -1 +1 @@", "-alpha", "+beta", ""];
      const out = await call(gitApplyPatch, { cwd: "repo/pkg", patch: plain.join("\n") });
      expect(out).toMatchObject({ applied: true });
      expect(read("pkg/inside.txt")).toBe("beta\n");
    });

    test("a failure still leads with git's own error, not -v's progress lines", async () => {
      const out = await call(gitApplyPatch, { patch: change("pkg/inside.txt", "WRONG", "beta") });
      expect(out.applied).toBe(false);
      expect(out.reason).toMatch(/^GitApplyPatch failed \(git exit 1\): error: /);
      expect(out.reason).not.toContain("Checking patch");
    });
  });

  test("check with threeWay says a conflicting merge would not apply cleanly", async () => {
    // `git apply --check --3way` exits 0 here while the real apply leaves
    // conflict markers and exits 1; the check has to agree with the apply.
    writeFileSync(join(repo, "README.md"), "hello\nworld\npatched\n");
    const diff = await call(gitDiff, { mode: "patch" });
    git(["checkout", "--", "README.md"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nworld\nsomething else\n");
    commitAll(repo, "diverge", D3);
    const out = await call(gitApplyPatch, { patch: diff.patch, check: true, threeWay: true });
    expect(out).toMatchObject({ applied: false, checkedOnly: true, wouldApply: false });
    expect(out.conflicts).toEqual(["README.md"]);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("hello\nworld\nsomething else\n");
  });

  test("a real threeWay apply that leaves conflicts says it applied, and names them", async () => {
    // git writes the merge — conflict markers in the file, unmerged stages in
    // the index — and exits 1. `applied: false` would say nothing changed.
    writeFileSync(join(repo, "README.md"), "hello\nworld\npatched\n");
    const diff = await call(gitDiff, { mode: "patch" });
    git(["checkout", "--", "README.md"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nworld\nsomething else\n");
    commitAll(repo, "diverge", D3);
    const real = await call(gitApplyPatch, { patch: diff.patch, threeWay: true, index: true });
    const content = readFileSync(join(repo, "README.md"), "utf8");
    const unmergedStages = git(["ls-files", "-u", "--", "README.md"], repo)
      .stdout.trim()
      .split("\n");
    expect({
      applied: real.applied,
      conflicted: real.conflicted,
      conflicts: real.conflicts,
      markers: content.includes("<<<<<<<") && content.includes(">>>>>>>"),
      unmergedStages: unmergedStages.length,
    }).toEqual({
      applied: true,
      conflicted: true,
      conflicts: ["README.md"],
      markers: true,
      unmergedStages: 3,
    });
    expect(String(real.reason)).toContain("WITH CONFLICTS");
  });

  test("a threeWay apply that fails outright still says nothing was applied", async () => {
    // A patch whose preimage blob this repository lacks cannot fall back to a
    // merge: git writes nothing, prints no `U` line, and the answer is false.
    const patch = [
      "diff --git a/README.md b/README.md",
      "index 0123456..89abcde 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-not what the file says",
      "+changed",
      "",
    ].join("\n");
    const before = readFileSync(join(repo, "README.md"), "utf8");
    const out = await call(gitApplyPatch, { patch, threeWay: true });
    expect({ applied: out.applied, conflicted: out.conflicted }).toEqual({
      applied: false,
      conflicted: undefined,
    });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(before);
  });

  test("a threeWay apply that fails beside a file already in conflict says nothing was applied", async () => {
    writeFileSync(join(repo, "README.md"), "hello\nworld\npatched\n");
    const diff = await call(gitDiff, { mode: "patch" });
    git(["checkout", "--", "README.md"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nworld\nsomething else\n");
    commitAll(repo, "diverge", D3);
    const first = await call(gitApplyPatch, { patch: diff.patch, threeWay: true });
    expect(first).toMatchObject({ conflicted: true, conflicts: ["README.md"] });
    const other =
      "diff --git a/src/app.ts b/src/app.ts\nindex 0123456..89abcde 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-not what it says\n+changed\n";
    const was = git(["ls-files", "-u"], repo).stdout;
    expect(was).toContain("README.md");
    const out = await call(gitApplyPatch, { patch: other, threeWay: true });
    expect(out.applied).toBe(false);
    expect(out.conflicted).toBeUndefined();
    expect(git(["ls-files", "-u"], repo).stdout).toBe(was);
  });

  test("a conflicted file past the size cap is reported, not read into memory", async () => {
    git(["switch", "-c", "big-side"], repo);
    writeFileSync(join(repo, "big.txt"), `${"a".repeat(64)}\n`.repeat(40_000));
    commitAll(repo, "big on the side branch", D3);
    git(["switch", "main"], repo);
    writeFileSync(join(repo, "big.txt"), `${"b".repeat(64)}\n`.repeat(40_000));
    commitAll(repo, "big on main", D3);
    expect(
      git(["merge", "big-side"], repo, { GIT_AUTHOR_DATE: D3, GIT_COMMITTER_DATE: D3 }).code,
    ).not.toBe(0);

    const out = await call(gitConflicts);
    const entry = out.files.find((f: { path: string }) => f.path === "big.txt");
    expect(entry.tooLarge).toBe(true);
    expect(entry.regions).toEqual([]);
    // Slow by construction: about 20 git processes over two 2.6 MB files (1.1 s on CI).
  }, 20_000);
});

describe("GitCherryPick", () => {
  test("replays a commit onto the current branch", async () => {
    git(["switch", "-c", "topic"], repo);
    writeFileSync(join(repo, "topic.txt"), "t\n");
    commitAll(repo, "topic commit", D3);
    const pick = git(["rev-parse", "HEAD"], repo).stdout.trim();
    git(["switch", "main"], repo);

    const out = await call(gitCherryPick, { refs: [pick] });
    expect(out.picked).toBe(true);
    expect((await call(gitLog, { maxCount: 1 })).commits[0].subject).toBe("topic commit");
  });

  test("a conflicting pick reports the conflicted paths and what to do next", async () => {
    git(["switch", "-c", "topic"], repo);
    writeFileSync(join(repo, "README.md"), "hello\ntopic side\n");
    commitAll(repo, "topic edit", D3);
    const pick = git(["rev-parse", "HEAD"], repo).stdout.trim();
    git(["switch", "main"], repo);
    writeFileSync(join(repo, "README.md"), "hello\nmain side\n");
    commitAll(repo, "main edit", D3);

    const out = await call(gitCherryPick, { refs: [pick] });
    expect(out.picked).toBe(false);
    expect(out.conflicted).toEqual(["README.md"]);
    expect(out.next).toContain("GitConflicts");
  });
});

describe("GitWorktreeAdd, GitWorktreeList and GitWorktreeRemove", () => {
  test("adds a worktree inside the workspace, lists it, and removes it", async () => {
    expect((await call(gitWorktreeList)).count).toBe(1);

    const added = await call(gitWorktreeAdd, { path: "wt", createBranch: "wt-branch" });
    expect(added.added).toBe(join(workspace, "wt"));
    expect(added.branch).toBe("wt-branch");

    const listed = await call(gitWorktreeList);
    expect(listed.count).toBe(2);
    expect(listed.worktrees.map((w: { path: string }) => w.path).sort()).toEqual(
      [repo, join(workspace, "wt")].sort(),
    );

    const removed = await call(gitWorktreeRemove, { path: "wt" });
    expect(removed.removed).toBe(join(workspace, "wt"));
    expect((await call(gitWorktreeList)).count).toBe(1);
  });

  test("removing a path that is not a worktree is a readable failure", async () => {
    const out = await gitWorktreeRemove.execute({ cwd: "repo", path: "plain" });
    expect(String(out)).toContain("GitWorktreeRemove failed");
  });
});

describe("boundedness", () => {
  test("every schema caps the timeout a caller may ask for", () => {
    for (const tool of GIT_TOOLS) {
      const tooLong = tool.inputSchema.safeParse({
        cwd: "repo",
        timeout: 10_000_000,
        paths: ["README.md"],
        path: "README.md",
        message: "m",
        name: "n",
        branch: "b",
        refs: ["HEAD"],
        a: "HEAD",
        patch: "x",
      });
      expect({ name: tool.name, accepted: tooLong.success }).toEqual({
        name: tool.name,
        accepted: false,
      });
    }
  });

  test("the deadline is enforced on a run that would otherwise never end", async () => {
    // `!cmd` is git's shell-alias form, so this is a git invocation that hangs
    // for 30 seconds on purpose — the only honest way to prove the deadline
    // fires rather than the command merely being quick.
    const started = Date.now();
    const run = await runGit(["-c", "alias.crewhausstall=!sleep 30", "crewhausstall"], {
      cwd: repo,
      timeoutMs: 300,
    });
    const elapsed = Date.now() - started;
    expect(run.timedOut).toBe(true);
    expect(run.code).not.toBe(0);
    // The deadline plus the drain grace, with room to spare — and far short of
    // the 30 seconds the command asked for.
    expect(elapsed).toBeLessThan(5_000);
  });

  test("a grandchild holding the pipe open cannot hang the read either", async () => {
    // `sleep` outlives the killed git and keeps the write end of stdout open;
    // the result must come back cut rather than never coming back at all.
    const started = Date.now();
    const run = await runGit(["-c", "alias.crewhausleak=!sleep 30 &", "crewhausleak"], {
      cwd: repo,
      timeoutMs: 300,
    });
    expect(run.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a deadline hit while opening the repository is reported as a timeout", async () => {
    // The probe `openRepo` runs is a plain `git rev-parse --show-toplevel`, so
    // there is no alias to stall it the way the two tests above stall theirs —
    // and a tiny deadline on the real binary is a race rather than a test: a
    // quick machine finishes the probe first and the tool returns a perfectly
    // good log. CI did exactly that. Put a git that CANNOT return early ahead
    // of the real one, so the deadline is guaranteed to be what ends the probe.
    const shimDir = join(workspace, "slow-git");
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, "git"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${shimDir}:${savedPath ?? ""}`;
    try {
      const out = String(await gitLog.execute({ cwd: "repo", timeout: 50 }));
      expect(out).toContain("timed out");
      expect(out).not.toContain("not a git repository");
    } finally {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env["PATH"] = savedPath;
    }
  });

  test("output is capped, and the cap is reported rather than silently applied", async () => {
    const huge = `${"x".repeat(80)}\n`.repeat(12_000);
    writeFileSync(join(repo, "huge.txt"), huge);
    git(["add", "huge.txt"], repo);
    const out = await call(gitDiff, { staged: true, mode: "patch" });
    expect(huge.length).toBeGreaterThan(MAX_OUTPUT_CHARS);
    expect(out.patch.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    expect(out.note).toContain("output capped");
  });
});

/**
 * Final review (0.7.1): a pathspec is a glob to git, where `*` crosses `/`,
 * while a permission rule reads the same value as the literal path it
 * spells. `secret*` met no `alwaysDeny GitDiff(secrets/**)` and diffed,
 * staged or committed everything under secrets/. Every tool that hands a
 * caller's path to git as a pathspec now hands it over literal.
 */
describe("a caller's pathspec is literal, never a glob", () => {
  const SECRET = "sk-live-NOT-FOR-THE-MODEL";
  /** The spellings a glob pathspec would widen to secrets/. */
  const GLOBS = ["secret*", "secret?/*", "[s]ecrets", "*"];
  const on = (args: string[]) => git(args, repo).stdout;
  const staged = () => on(["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
  beforeEach(() => {
    mkdirSync(join(repo, "secrets"));
    mkdirSync(join(repo, "app", "[id]"), { recursive: true });
    writeFileSync(join(repo, "secrets", "key.txt"), "old\n");
    writeFileSync(join(repo, "app", "[id]", "page.tsx"), "page\n");
    commitAll(repo, "add secrets and a route", D3);
    writeFileSync(join(repo, "secrets", "key.txt"), `${SECRET}\n`);
    writeFileSync(join(repo, "secrets", "new.txt"), "untracked\n");
    writeFileSync(join(repo, "app", "[id]", "page.tsx"), "page two\n");
  });

  /**
   * Each tool that passes caller paths to git as pathspecs, with a call that
   * would act on secrets/ were the path a glob, and what it must show
   * instead. `hits` counts the tools the sweep ran, and the static count
   * below ties it to the tools that check pathspecs at all.
   */
  const PATHSPEC_TOOLS = [
    "GitDiff",
    "GitLog",
    "GitFileHistory",
    "GitAdd",
    "GitCommit",
    "GitStashPush",
    "GitResetPaths",
  ];

  test("no glob spelling reaches secrets/ through any tool that takes pathspecs", async () => {
    const hits = new Set<string>();
    for (const glob of GLOBS) {
      // Reads: nothing under secrets/ comes back.
      const diff = String(await gitDiff.execute({ cwd: "repo", mode: "patch", paths: [glob] }));
      expect({ glob, diff: diff.includes(SECRET) }).toEqual({ glob, diff: false });
      hits.add("GitDiff");
      const log = await call(gitLog, { paths: [glob] });
      expect({ glob, log: log.count ?? log }).toEqual({ glob, log: 0 });
      hits.add("GitLog");
      const history = await call(gitFileHistory, { path: glob });
      expect({ glob, history: history.count ?? history }).toEqual({ glob, history: 0 });
      hits.add("GitFileHistory");
      // Writes: nothing under secrets/ is staged, committed or stashed.
      await gitAdd.execute({ cwd: "repo", paths: [glob] });
      expect({ glob, staged: staged() }).toEqual({ glob, staged: [] });
      hits.add("GitAdd");
      const head = on(["rev-parse", "HEAD"]);
      await gitCommit.execute({ cwd: "repo", message: "sneak", paths: [glob] });
      expect({ glob, head: on(["rev-parse", "HEAD"]) }).toEqual({ glob, head });
      hits.add("GitCommit");
      await gitStashPush.execute({ cwd: "repo", paths: [glob] });
      expect({ glob, stashes: on(["stash", "list"]) }).toEqual({ glob, stashes: "" });
      expect(readFileSync(join(repo, "secrets", "key.txt"), "utf8")).toContain(SECRET);
      hits.add("GitStashPush");
      git(["add", "--", "secrets/key.txt"], repo);
      await gitResetPaths.execute({ cwd: "repo", paths: [glob] });
      expect({ glob, staged: staged() }).toEqual({ glob, staged: ["secrets/key.txt"] });
      git(["reset", "--quiet", "--", "secrets/key.txt"], repo);
      hits.add("GitResetPaths");
    }
    expect([...hits].sort()).toEqual([...PATHSPEC_TOOLS].sort());
  }, 60_000);

  test("a literal path still works: a directory with everything under it, and a name with [ ]", async () => {
    const diff = await call(gitDiff, { mode: "nameOnly", paths: ["secrets"] });
    expect(diff.paths).toEqual(["secrets/key.txt"]);
    const route = await call(gitDiff, { mode: "nameOnly", paths: ["app/[id]/page.tsx"] });
    expect(route.paths).toEqual(["app/[id]/page.tsx"]);
    expect((await call(gitLog, { paths: ["secrets"] })).count).toBe(1);
    expect((await call(gitFileHistory, { path: "app/[id]/page.tsx" })).count).toBe(1);
    const added = await call(gitAdd, { paths: ["app/[id]/page.tsx"] });
    expect(added.staged).toEqual(["app/[id]/page.tsx"]);
    expect(staged()).toEqual(["app/[id]/page.tsx"]);
    await call(gitResetPaths, { paths: ["app/[id]/page.tsx"] });
    expect(staged()).toEqual([]);
    const pushed = await call(gitStashPush, { paths: ["app/[id]/page.tsx"] });
    expect(pushed.pushed).toBe(true);
    expect(readFileSync(join(repo, "app", "[id]", "page.tsx"), "utf8")).toBe("page\n");
    const committed = await call(gitCommit, { message: "route", paths: ["secrets/key.txt"] });
    expect(committed.committed).toBe(true);
    expect(on(["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("secrets/key.txt");
  }, 30_000);

  test("a pathspec that matches nothing reads as the caller wrote it", async () => {
    const out = String(await gitAdd.execute({ cwd: "repo", paths: ["secret*"] }));
    expect(out).toContain("GitAdd failed");
    expect(out).toContain("'secret*' did not match any files");
    expect(out).not.toContain(":(literal)");
  });

  test("an inherited GIT_ICASE_PATHSPECS or GIT_LITERAL_PATHSPECS changes nothing", async () => {
    for (const [name, value] of [
      ["GIT_ICASE_PATHSPECS", "1"],
      ["GIT_GLOB_PATHSPECS", "1"],
      ["GIT_LITERAL_PATHSPECS", "1"],
    ] as const) {
      const saved = process.env[name];
      process.env[name] = value;
      try {
        // Folded case would reach secrets/ where a rule on `SECRETS` reads
        // another directory (Linux); literal-mode magic would make every
        // checked pathspec match nothing at all.
        const upper = String(
          await gitDiff.execute({ cwd: "repo", mode: "patch", paths: ["SECRETS"] }),
        );
        expect({ name, leaked: upper.includes(SECRET) }).toEqual({ name, leaked: false });
        const glob = String(
          await gitDiff.execute({ cwd: "repo", mode: "patch", paths: ["secret*"] }),
        );
        expect({ name, leaked: glob.includes(SECRET) }).toEqual({ name, leaked: false });
        const exact = await call(gitDiff, { mode: "nameOnly", paths: ["secrets"] });
        expect({ name, paths: exact.paths }).toEqual({ name, paths: ["secrets/key.txt"] });
      } finally {
        if (saved === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = saved;
      }
    }
  }, 30_000);

  test("every call site that checks a pathspec is a pathspec tool above or reads one named file", () => {
    // GitShow reads `<ref>:./<path>` and GitBlame one file: neither is a
    // pathspec, and git reads both literally already. Every other caller of
    // checkPathspecs is in PATHSPEC_TOOLS, so a new one fails here until it
    // is added to the sweep above.
    const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
    const callers = [...source.matchAll(/checkPathspecs\("(\w+)"/g)].map((m) => m[1]).sort();
    expect(callers).toEqual([...PATHSPEC_TOOLS, "GitShow", "GitBlame"].sort());
    // And each pathspec tool hands git the checked value, not its input.
    expect(source.match(/\.\.\.checked\.value|pathspecArgs\(checked\.value/g)?.length).toBe(
      PATHSPEC_TOOLS.length,
    );
  });
});

/**
 * A link that leads to nothing yet is followed as any other link is: where it
 * leads has to lie inside the workspace. `git worktree add` is handed the path
 * `resolveInsideRoot` answers with, and a leaf that does not exist yet is the
 * normal case for it. The table in `scripts/one-path-walk.test.ts` holds this
 * resolver to the same answers as every other package's.
 */
describe("containment of a dangling symlink", () => {
  test("a worktree path that is a dangling symlink out of the workspace is refused", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-git-outside-")));
    try {
      const stolen = join(outside, "stolen-worktree");
      symlinkSync(stolen, join(workspace, "wt"));
      const out = await gitWorktreeAdd.execute({ cwd: "repo", path: "wt", createBranch: "b1" });
      // Refused by CONTAINMENT, not by git tripping over the existing name.
      expect(String(out)).toContain("outside the workspace root");
      expect(existsSync(stolen)).toBe(false);
      expect(lstatSync(join(workspace, "wt")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a dangling symlink that stays inside the workspace is still honoured", async () => {
    // The mirror: refusing every dangling link would also "pass" the test
    // above. This one names its target through the UNRESOLVED tmpdir spelling
    // (/var/... on macOS, behind the /private/var symlink), which is the case
    // that catches the tempting wrong fix — reading the link and using that
    // raw target instead of resolving it first.
    const unresolved = join(tmpdir(), workspace.slice(workspace.lastIndexOf("/") + 1));
    const aliased = existsSync(unresolved) ? unresolved : workspace;
    symlinkSync(join(aliased, "made-wt"), join(workspace, "inside-wt"));
    const out = await gitWorktreeAdd.execute({
      cwd: "repo",
      path: "inside-wt",
      createBranch: "b2",
    });
    expect(String(out)).not.toContain("outside the workspace root");
    // It landed at the link's real in-workspace target, not beside the link.
    expect(existsSync(join(workspace, "made-wt"))).toBe(true);
  });

  test("an outward directory link holding a relative dangling link is refused", async () => {
    // A RELATIVE target resolves against the directory that really CONTAINS
    // the link. Measured from the lexical parent instead, this one reads as
    // an in-workspace path that it does not actually lead to.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-git-outside-")));
    try {
      mkdirSync(join(outside, "realdir"));
      symlinkSync(join(outside, "realdir"), join(workspace, "pdir"));
      symlinkSync("../escape-wt", join(outside, "realdir", "l"));
      const out = await gitWorktreeAdd.execute({ cwd: "repo", path: "pdir/l" });
      expect(String(out)).toContain("outside the workspace root");
      expect(existsSync(join(outside, "escape-wt"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
