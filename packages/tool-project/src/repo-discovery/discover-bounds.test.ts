/**
 * What bounds a discovery: one deadline over every repository and issue, a folder read only
 * while a folder, and no link, is at the path that was added, a check that fails when what it
 * checks cannot be listed, and a person's exclusion that holds for the life of the harness.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  ensureDigestKey,
  projectDirOf,
  readConnectionBindings,
  rotateDigestKey,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import { runGit } from "@crewhaus/tool-git/run";
import {
  type Bench,
  REPO,
  TOKEN_VARIABLE,
  bench,
} from "../../../tool-work/src/workspace/test-helpers";
import { type DiscoverDeps, discoverProject } from "./discover";
import { isoWeekOf, renderReport } from "./report";
import { DISCOVER_DEADLINE_MS } from "./rules";
import { projectStore } from "./store";

type GitPort = NonNullable<DiscoverDeps["git"]>;

const open: Bench[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const b of open.splice(0)) await b.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
// Each test against the fake host spawns git many times; CI's runners are far slower than a laptop.
const SLOW = 60_000;
const ACTOR = { by: mintId("prn") };

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function bind(harness: string, name: string, over: Partial<ConnectionBinding>) {
  const before = readConnectionBindings(harness);
  const wrote = await writeConnectionBindings(
    harness,
    {
      set: name,
      binding: {
        connection: mintId("con"),
        kind: "repository",
        provider: "local",
        scope: "read",
        boundAt: "2026-11-01T00:00:00.000Z",
        boundBy: ACTOR.by,
        ...over,
      },
    },
    { expectedRev: before.state === "present" ? before.file.rev : 0 },
  );
  if (!wrote.ok) throw new Error(wrote.reason);
}

/** A binding whose connection was added for the server at `at`: its credential goes there only. */
const onHost = (at: string) =>
  ({
    provider: "github",
    repo: REPO,
    credentialRef: { kind: "env", name: TOKEN_VARIABLE },
    apiOrigin: at,
  }) as const;

function bindingOf(harness: string, name: string): ConnectionBinding | undefined {
  const read = readConnectionBindings(harness);
  return read.state === "present" ? read.file.bindings[name] : undefined;
}

const depsFor = (b: Bench) => ({
  env: b.env,
  build: undefined,
  actor: ACTOR,
  server: { api: b.fake.url, git: b.fake.url },
  allowPrivateTarget: true as const,
});

/** Everything the project record holds, names and contents, as one text. */
function projectText(harness: string): string {
  const root = join(harness, projectDirOf(harness));
  if (!existsSync(root)) return "";
  const out: string[] = [];
  for (const rel of readdirSync(root, { recursive: true, withFileTypes: true })) {
    out.push(rel.name);
    if (rel.isFile()) out.push(readFileSync(join(rel.parentPath, rel.name), "utf8"));
  }
  return out.join("\n");
}

const rowsOf = (harness: string) =>
  projectStore(harness)
    .sources({ cap: 200 })
    .rows.map((r) => ({ ...r, ref: projectStore(harness).body(r.id)?.ref }));

/** The newest manifest's left-out lines. */
function leftOut(harness: string) {
  return (projectStore(harness).manifest()?.omitted ?? []).map((e) => [e.binding, e.ref, e.reason]);
}

describe("one deadline bounds a whole discovery", () => {
  /**
   * Real git until it fetches, which waits for `release`. `signals` is what each step was
   * given, but for the short local ones that ask git's version and the clone's own settings.
   */
  function stuckGit(onFetch: () => void) {
    const signals: (AbortSignal | undefined)[] = [];
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen = { inFlight: 0, calls: 0 };
    const run: GitPort = async (args, opts) => {
      if (!args.includes("--version") && !args.includes("config")) signals.push(opts.signal);
      seen.calls += 1;
      seen.inFlight += 1;
      try {
        if (args.includes("fetch")) {
          onFetch();
          await released;
        }
        // It never looks at the signal: an answer comes whatever the discovery did.
        const { signal: _ignored, ...rest } = opts;
        return await runGit(args, rest);
      } finally {
        seen.inFlight -= 1;
      }
    };
    /** Let the fetch answer, and wait until nothing it started is still running. */
    const settle = async (): Promise<void> => {
      const before = seen.calls;
      release();
      for (let quiet = 0; quiet < 50; ) {
        const calls = seen.calls;
        await new Promise((resolve) => setTimeout(resolve, 2));
        quiet = seen.inFlight === 0 && seen.calls === calls ? quiet + 1 : 0;
      }
      // The fetch answered, so the engine went on to its next step.
      expect(seen.calls).toBeGreaterThan(before);
    };
    return { run, signals, settle };
  }

  for (const which of ["deadlineSignal", "signal"] as const) {
    test(
      `a git that never answers ends with the ${which}: failed, the rest recorded, and nothing it says later counts`,
      async () => {
        const b = await bench();
        open.push(b);
        const folder = tempDir("tool-project-alpha-");
        writeFileSync(join(folder, "README.md"), "# Alpha\n");
        await bind(b.dir, "alpha", { path: folder });
        await bind(b.dir, "app", onHost(b.fake.url));
        const first = await discoverProject(b.dir, depsFor(b));
        expect(first).toMatchObject({
          ok: true,
          bindings: [
            { name: "alpha", sync: "not-needed" },
            { name: "app", sync: "ok" },
          ],
        });
        const okAt = bindingOf(b.dir, "app")?.okAt;
        expect(okAt).toBeDefined();
        const before = rowsOf(b.dir).filter((r) => r.binding === "app");
        expect(before.map((r) => r.ref)).toContain("README.md");

        writeFileSync(join(folder, "CONTRIBUTING.md"), "Open a pull request.\n");
        const ended = new AbortController();
        const git = stuckGit(() => ended.abort());
        const answer = await discoverProject(b.dir, {
          ...depsFor(b),
          git: git.run,
          [which]: ended.signal,
        });
        expect(answer).toMatchObject({
          ok: true,
          bindings: [
            { name: "alpha", sync: "not-needed" },
            { name: "app", sync: "failed", why: "The check took too long" },
          ],
        });
        // Alone, or combined with the other, the signal reached every call.
        expect(git.signals.length).toBeGreaterThan(0);
        for (const signal of git.signals) expect(signal?.aborted).toBe(true);
        expect(leftOut(b.dir)).toContainEqual(["app", "(the repository)", "timed-out"]);
        expect(rowsOf(b.dir).filter((r) => r.binding === "app")).toEqual(before);
        expect(rowsOf(b.dir).map((r) => r.ref)).toContain("CONTRIBUTING.md");
        expect(projectStore(b.dir).map()?.maps).toHaveProperty("app");

        await git.settle();
        expect(bindingOf(b.dir, "app")).toMatchObject({
          sync: "failed",
          why: "The check took too long",
          okAt,
        });
      },
      SLOW,
    );
  }

  test(
    "an issue read that never answers: its repository's files are kept, the issues are left out",
    async () => {
      const b = await bench();
      open.push(b);
      const ended = new AbortController();
      const asked: string[] = [];
      // The fake host, but for its issues: a question about one is never answered.
      const silent = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const { pathname, search } = new URL(req.url);
          if (!pathname.includes("/issues/")) {
            return fetch(`${b.fake.url}${pathname}${search}`, {
              method: req.method,
              headers: req.headers,
              decompress: false,
              ...(req.method === "GET" ? {} : { body: await req.arrayBuffer() }),
            });
          }
          asked.push(pathname);
          ended.abort();
          return new Promise<Response>(() => undefined);
        },
      });
      try {
        await bind(b.dir, "app", onHost(silent.url.origin));
        const answer = await discoverProject(b.dir, {
          ...depsFor(b),
          issues: ["app#7", "app#8"],
          deadlineSignal: ended.signal,
        });
        expect(asked).toEqual([`/repos/${REPO}/issues/7`]);
        expect(answer).toMatchObject({
          ok: true,
          bindings: [{ name: "app", sync: "failed", why: "The check took too long" }],
        });
      } finally {
        await silent.stop(true);
      }
      expect(rowsOf(b.dir).map((r) => r.ref)).toContain("README.md");
      expect(projectStore(b.dir).manifest()?.omitted).toContainEqual(
        expect.objectContaining({
          ref: "(the rest of the issues)",
          reason: "timed-out",
          count: 2,
        }),
      );
      // Its clone was brought up to date before the issues: that check went well.
      expect(bindingOf(b.dir, "app")).toMatchObject({
        sync: "failed",
        why: "The check took too long",
        okAt: expect.any(String),
      });
    },
    SLOW,
  );

  for (const [step, rest] of [
    ["ls-tree", "(the repository)"],
    ["cat-file", "(the rest of the files)"],
    ["log", "(the history)"],
  ] as const) {
    test(
      `a git that never answers a clone's ${step} is left behind: ${rest}`,
      async () => {
        const b = await bench();
        open.push(b);
        await bind(b.dir, "app", onHost(b.fake.url));
        const ended = new AbortController();
        let stalled = 0;
        const git: GitPort = async (args, opts) => {
          if (args.includes(step)) {
            stalled += 1;
            ended.abort();
            // Never an answer, whatever the signal it was given says.
            return new Promise(() => undefined);
          }
          const { signal: _ignored, ...others } = opts;
          return runGit(args, others);
        };
        expect(
          await discoverProject(b.dir, { ...depsFor(b), git, deadlineSignal: ended.signal }),
        ).toMatchObject({
          ok: true,
          bindings: [{ name: "app", sync: "failed", why: "The check took too long" }],
        });
        expect(stalled).toBe(1);
        expect(leftOut(b.dir)).toContainEqual(["app", rest, "timed-out"]);
        expect(bindingOf(b.dir, "app")).toMatchObject({
          sync: "failed",
          why: "The check took too long",
        });
      },
      SLOW,
    );
  }

  test("without a signal of its own a discovery is given the deadline", async () => {
    const harness = tempDir("tool-project-harness-");
    const folder = tempDir("tool-project-folder-");
    writeFileSync(join(folder, "README.md"), "# Site\n");
    await bind(harness, "site", { path: folder });
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
      ms === DISCOVER_DEADLINE_MS ? AbortSignal.abort() : new AbortController().signal,
    );
    try {
      // The signal it made has ended already, so this discovery ends with it.
      expect(
        await discoverProject(harness, { env: {}, build: undefined, actor: ACTOR }),
      ).toMatchObject({
        ok: true,
        bindings: [{ name: "site", sync: "failed", why: "The check took too long" }],
      });
      expect(timeout).toHaveBeenCalledWith(DISCOVER_DEADLINE_MS);
    } finally {
      timeout.mockRestore();
    }
  });

  test("a folder the deadline cut short is failed, in the answer and on its binding", async () => {
    const harness = tempDir("tool-project-harness-");
    const folder = tempDir("tool-project-folder-");
    writeFileSync(join(folder, "CONTRIBUTING.md"), "One.\n");
    writeFileSync(join(folder, "README.md"), "Two.\n");
    await bind(harness, "site", { path: folder });
    const failed = { name: "site", sync: "failed", why: "The check took too long" };
    const deps = { env: {}, build: undefined, actor: ACTOR };
    expect(
      await discoverProject(harness, { ...deps, deadlineSignal: AbortSignal.abort() }),
    ).toMatchObject({ ok: true, included: 0, bindings: [failed] });
    expect(leftOut(harness)).toEqual([["site", "(the folder)", "timed-out"]]);
    expect(bindingOf(harness, "site")).toMatchObject({ sync: "failed", why: failed.why });
    expect(bindingOf(harness, "site")?.okAt).toBeUndefined();

    const ended = new AbortController();
    expect(
      await discoverProject(harness, {
        ...deps,
        deadlineSignal: ended.signal,
        classify: async (text, opts) => {
          if (text.includes("Two.")) ended.abort();
          const { classifyBoundary } = await import("@crewhaus/boundary-classifier");
          return classifyBoundary(text, opts);
        },
      }),
    ).toMatchObject({ ok: true, included: 1, bindings: [failed] });
    expect(projectStore(harness).unread()).toEqual([
      { binding: "site", part: "the rest of the files", reason: "timed-out", count: 1 },
      { binding: "site", part: "the history", reason: "timed-out" },
    ]);
    expect(bindingOf(harness, "site")).toMatchObject({ sync: "failed", why: failed.why });
    expect(bindingOf(harness, "site")?.okAt).toBeUndefined();
  });
});

describe("a folder is read only while a folder, and no link, is at the path that was added", () => {
  const MARKER = "planted-elsewhere-8841";

  async function added() {
    const harness = tempDir("tool-project-harness-");
    const parent = tempDir("tool-project-parent-");
    const folder = join(parent, "site");
    mkdirSync(folder);
    writeFileSync(join(folder, "README.md"), "# Site\n");
    await bind(harness, "site", { path: folder });
    const deps = { env: {}, build: undefined, actor: ACTOR };
    expect(await discoverProject(harness, deps)).toMatchObject({
      ok: true,
      included: 1,
      bindings: [{ name: "site", sync: "not-needed" }],
    });
    expect(bindingOf(harness, "site")).toMatchObject({ sync: "ok" });
    const elsewhere = tempDir("tool-project-elsewhere-");
    mkdirSync(join(elsewhere, "site"));
    writeFileSync(join(elsewhere, "site", "README.md"), `# ${MARKER}\n`);
    writeFileSync(join(elsewhere, "site", `${MARKER}.md`), MARKER);
    return { harness, parent, folder, elsewhere, deps };
  }

  const refused = async (at: Awaited<ReturnType<typeof added>>) => {
    const okAt = bindingOf(at.harness, "site")?.okAt;
    const before = rowsOf(at.harness);
    expect(await discoverProject(at.harness, at.deps)).toMatchObject({
      ok: true,
      included: 0,
      bindings: [{ name: "site", sync: "failed", why: "The folder is not the one that was added" }],
    });
    expect(leftOut(at.harness)).toEqual([["site", "(the folder)", "outside-root"]]);
    expect(projectText(at.harness)).not.toContain(MARKER);
    expect(rowsOf(at.harness)).toEqual(before);
    expect(bindingOf(at.harness, "site")).toMatchObject({
      sync: "failed",
      why: "The folder is not the one that was added",
      okAt,
    });
  };

  test("its place taken by a link: nothing of the target is read, and putting it back reads it", async () => {
    const at = await added();
    renameSync(at.folder, `${at.folder}-kept`);
    symlinkSync(join(at.elsewhere, "site"), at.folder);
    await refused(at);
    rmSync(at.folder);
    renameSync(`${at.folder}-kept`, at.folder);
    expect(await discoverProject(at.harness, at.deps)).toMatchObject({
      ok: true,
      included: 1,
      bindings: [{ name: "site", sync: "not-needed" }],
    });
    const again = bindingOf(at.harness, "site");
    expect(again).toMatchObject({ sync: "ok" });
    expect(again?.why).toBeUndefined();
    expect(again?.okAt).toBe(again?.syncedAt as string);
  });

  test("a real folder reached through a linked parent is not read", async () => {
    const at = await added();
    renameSync(at.parent, `${at.parent}-kept`);
    dirs.push(`${at.parent}-kept`);
    symlinkSync(at.elsewhere, at.parent);
    await refused(at);
  });

  test("a link put at its path while it is read: nothing of that read is kept", async () => {
    const at = await added();
    let swapped = false;
    expect(
      await discoverProject(at.harness, {
        ...at.deps,
        classify: async (text, opts) => {
          if (!swapped) {
            swapped = true;
            renameSync(at.folder, `${at.folder}-kept`);
            symlinkSync(join(at.elsewhere, "site"), at.folder);
          }
          const { classifyBoundary } = await import("@crewhaus/boundary-classifier");
          return classifyBoundary(text, opts);
        },
      }),
    ).toMatchObject({ ok: true, included: 0, bindings: [{ sync: "failed" }] });
    expect(swapped).toBe(true);
    expect(leftOut(at.harness)).toEqual([["site", "(the folder)", "outside-root"]]);
    expect(projectText(at.harness)).not.toContain(MARKER);
  });
});

describe("what cannot be listed is a failed check, never an empty project", () => {
  // A mode refuses nobody on Windows, nor the superuser.
  const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;

  test.skipIf(!modesHold)(
    "a folder that does not open keeps what an earlier read recorded",
    async () => {
      const harness = tempDir("tool-project-harness-");
      const parent = tempDir("tool-project-parent-");
      const folder = join(parent, "site");
      mkdirSync(folder);
      writeFileSync(join(folder, "README.md"), "# Site\n");
      await bind(harness, "site", { path: folder });
      const deps = { env: {}, build: undefined, actor: ACTOR };
      await discoverProject(harness, deps);
      const okAt = bindingOf(harness, "site")?.okAt;
      const [before, map] = [rowsOf(harness), projectStore(harness).map()?.maps];
      expect(before).toHaveLength(1);
      // The folder shut, the folder listed and not entered, and the folder above it shut.
      for (const [path, mode] of [
        [folder, 0o000],
        [folder, 0o444],
        [parent, 0o000],
      ] as const) {
        chmodSync(path, mode);
        try {
          expect(await discoverProject(harness, deps)).toMatchObject({
            ok: true,
            included: 0,
            bindings: [{ name: "site", sync: "failed", why: "Home could not open the folder" }],
          });
        } finally {
          chmodSync(path, 0o755);
        }
        expect(projectStore(harness).unread()).toEqual([
          { binding: "site", part: "the folder", reason: "unreadable" },
        ]);
        expect(bindingOf(harness, "site")).toMatchObject({ sync: "failed", okAt });
        expect(rowsOf(harness)).toEqual(before);
        expect(projectStore(harness).map()?.maps).toEqual(map);
      }
      mkdirSync(join(folder, "docs"));
      chmodSync(join(folder, "docs"), 0o000);
      try {
        expect(await discoverProject(harness, deps)).toMatchObject({
          included: 1,
          bindings: [{ name: "site", sync: "not-needed" }],
        });
      } finally {
        chmodSync(join(folder, "docs"), 0o755);
      }
      expect(projectStore(harness).unread()).toEqual([
        { binding: "site", part: "some folders", reason: "unreadable", count: 1 },
      ]);
    },
  );

  test(
    "a clone whose files git cannot list",
    async () => {
      const b = await bench();
      open.push(b);
      await bind(b.dir, "app", onHost(b.fake.url));
      await discoverProject(b.dir, depsFor(b));
      const okAt = bindingOf(b.dir, "app")?.okAt;
      const map = projectStore(b.dir).map()?.maps;
      const git: GitPort = async (args, opts) => {
        const done = await runGit(args, opts);
        return args.includes("ls-tree") ? { ...done, code: 128, stdout: "" } : done;
      };
      const why = "The repository's files could not be listed";
      expect(await discoverProject(b.dir, { ...depsFor(b), git })).toMatchObject({
        ok: true,
        bindings: [{ name: "app", sync: "failed", why }],
      });
      expect(leftOut(b.dir)).toContainEqual(["app", "(the repository)", "unreadable"]);
      expect(bindingOf(b.dir, "app")).toMatchObject({ sync: "failed", why });
      expect(bindingOf(b.dir, "app")?.okAt).toBeDefined();
      expect(okAt).toBeDefined();
      expect(projectStore(b.dir).map()?.maps).toEqual(map);
    },
    SLOW,
  );
});

describe("a person's exclusion holds for the life of the harness", () => {
  test("across an erasure: still left out, its text not kept, and no source listed twice", async () => {
    const harness = tempDir("tool-project-harness-");
    const folder = tempDir("tool-project-folder-");
    const PRIVATE = "planted-private-text-2290";
    writeFileSync(join(folder, "README.md"), `# ${PRIVATE}\n`);
    writeFileSync(join(folder, "CONTRIBUTING.md"), "Open a pull request.\n");
    await bind(harness, "site", { path: folder });
    const week1 = Date.parse("2026-11-18T12:00:00.000Z");
    const week2 = Date.parse("2026-11-26T12:00:00.000Z");
    const deps = { env: {}, build: undefined, actor: ACTOR };
    await discoverProject(harness, { ...deps, now: () => week1 });
    const first = rowsOf(harness);
    const readme = first.find((r) => r.ref === "README.md")?.id as string;
    expect(first).toHaveLength(2);
    expect((await projectStore(harness).exclude(readme, true, ACTOR)).ok).toBe(true);

    // What an erasure does to the harness's digest key.
    expect((await ensureDigestKey(harness)).state).toBe("present");
    expect(await rotateDigestKey(harness)).toEqual({ rotated: true });
    expect(await discoverProject(harness, { ...deps, now: () => week2 })).toMatchObject({
      ok: true,
      sources: 2,
    });

    expect(
      rowsOf(harness)
        .map((r) => r.id)
        .sort(),
    ).toEqual(first.map((r) => r.id).sort());
    expect(projectStore(harness).source(readme)).toMatchObject({ state: "excluded" });
    expect(projectStore(harness).body(readme)).toBeUndefined();
    expect(projectText(harness)).not.toContain(PRIVATE);
    // A source nobody changed is no news.
    expect(renderReport(harness, isoWeekOf(week2), { now: () => week2 })).toContain(
      "Nothing new this week.",
    );
  });
});
