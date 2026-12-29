/**
 * The engine's merge steps and the seams every step goes through: held-out checks on a
 * throwaway export of the merge result (never the agent's worktree), the merge at an exact
 * head, a revert that is exactly the merge's inverse, the credential variables named before
 * any git call, the clone's settings read at every entry and after every call that carries
 * the token, URL-scoped network switches pinned on the command line, an over-limits grant
 * spent only through a verified consume, Home's address only when it is public, and checks
 * that were needed and did not run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { mintId } from "@crewhaus/control-contract";
import {
  appendDelegationLog,
  casAppend,
  decisionsLedger,
  foldStates,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import { runGit } from "@crewhaus/tool-git/run";
import { checkSetDigest, heldOutKey, readAttempts, readWorkspaces } from "../work-items/index";
import { createWorkspaceTools } from "../workspace-tools";
import type { BindingsFile } from "./bindings";
import type { CheckRunner } from "./checks";
import { type GitPort, git } from "./git";
import { publicHomeLink, publicHomeOrigin } from "./home-link";
import { overLimitsPort } from "./limits";
import { mergeComment, revertBody, revertTitle } from "./pr-body";
import { cloneReader, rewritesHistory } from "./reader";
import { appendOutcome } from "./records";
import {
  type Bench,
  HARNESS,
  MERGE_CEILING,
  PERSON,
  REPO,
  aroundGit,
  bench,
  commitFiles,
  deployCeiling,
  fetchIntoClone,
  hostMessage,
  hostRunner,
  noteOf,
  openMergeDecision,
  plainGit,
  pushFromClone,
  refuseMerge,
  writeMergeRule,
} from "./test-helpers";
import { workspaceView } from "./view";

const open: Bench[] = [];
async function fresh(): Promise<Bench> {
  const b = await bench();
  open.push(b);
  return b;
}
afterEach(async () => {
  for (const b of open.splice(0)) await b.stop();
});

// Each test spawns git dozens of times; CI's runners are far slower than a laptop.
const SLOW = 90_000;

/** A run of the real git runner that records every call. */
function spyGit(before?: (args: readonly string[]) => void) {
  const calls: {
    readonly args: readonly string[];
    readonly env: Record<string, string>;
    readonly drop: readonly string[];
  }[] = [];
  const run: GitPort = (args, opts) => {
    before?.(args);
    calls.push({
      args: [...(opts.configArgs ?? []), ...args],
      env: { ...opts.env },
      drop: opts.isolatedEnv?.dropNames ?? [],
    });
    return runGit(args, opts);
  };
  return { run, calls };
}

/**
 * An item published as a pull request; answers its id, the PR and the head it opened at.
 * `files` are written beside the change; a text `-> target` is a symbolic link to `target`.
 */
async function published(
  b: Bench,
  engine = b.engine(),
  change = "export const parse = 2;\n",
  files: Readonly<Record<string, string>> = {},
  also: (worktree: string) => void = () => {},
) {
  const wi = await b.item();
  const opened = await engine.open(wi, { actor: HARNESS });
  if (!opened.ok) throw new Error(opened.message);
  b.write(opened.worktree, "src/dates.ts", change);
  for (const [path, text] of Object.entries(files)) {
    // `-> target` is a symbolic link to `target`.
    if (text.startsWith("-> ")) symlinkSync(text.slice(3), join(b.dir, opened.worktree, path));
    else b.write(opened.worktree, path, text);
  }
  also(join(b.dir, opened.worktree));
  const answer = await b.publish(engine, wi);
  if (!answer.ok || answer.state !== "done") throw new Error(JSON.stringify(answer));
  const pull = b.fake.pullOf(REPO, answer.pr as number) as { head: { sha: string } };
  return { wi, engine, opened, pr: answer.pr as number, head: pull.head.sha };
}

/** A decision's row as the ledger holds it. */
function rowOf(dir: string, id: string): Readonly<Record<string, unknown>> {
  const fold = foldStates(decisionsLedger(dir));
  return (fold.ok ? fold.objects.get(id)?.record : undefined) ?? {};
}

/**
 * Write a commit-graph file for everything in the bench's managed clone, with one commit's
 * record in it naming another tree or another first parent than the commit itself does.
 */
function graphSaying(
  b: Bench,
  commit: string,
  says: { readonly tree: string } | { readonly parent: string },
): void {
  const clone = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
  plainGit(b.dir, ["--git-dir", clone, "commit-graph", "write", "--reachable"]);
  const at = join(clone, "objects", "info", "commit-graph");
  const bytes = readFileSync(at);
  // Each chunk by its name, then where it starts.
  const chunk = (name: string): number => {
    const row = bytes.indexOf(name, 8, "latin1");
    if (row < 0) throw new Error(`the commit-graph has no ${name}`);
    return Number(bytes.readBigUInt64BE(row + 4));
  };
  const [names, records] = [chunk("OIDL"), chunk("CDAT")];
  const place = (sha: string): number => {
    const found = bytes.indexOf(Buffer.from(sha, "hex"), names);
    if (found < 0 || found >= records) throw new Error(`${sha} is not in the commit-graph`);
    return (found - names) / 20;
  };
  const record = records + place(commit) * 36;
  if ("tree" in says) bytes.write(says.tree, record, "hex");
  else bytes.writeUInt32BE(place(says.parent), record + 20);
  rmSync(at);
  writeFileSync(at, bytes);
}

/** The list these checks run under, unless a test says otherwise. */
const LISTED = { mayChange: ["src/**/*.ts"], protectedPaths: [] as readonly string[] };

const exportsOf = (b: Bench): string[] => {
  const dir = join(b.dir, ".crewhaus", "workspaces", "app", "held-out");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("held-out checks on the merge result", () => {
  test(
    "a failing held-out command fails while the declared checks pass; logs kept, the export gone",
    async () => {
      const b = await fresh();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [["true"]] })] };
      const p = await published(b);
      const base = b.fake.branchSha(REPO, "main") as string;
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: base,
        headSha: p.head,
        extra: [["false"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail" });
      if (!answer.ok) return;
      expect(answer.results.map((r) => [r.check, r.exit])).toEqual([
        ["true", 0],
        ["false", 1],
      ]);
      expect(answer.mergeTree).toMatch(/^[0-9a-f]{40}$/);
      for (const r of answer.results) {
        expect(existsSync(join(b.dir, ".crewhaus/run/control/work/checks", p.wi, r.log))).toBe(
          true,
        );
      }
      // Recorded for exactly that check list: the declared one, then the held-out one.
      expect(answer.checkSet).toBe(checkSetDigest([["true"], ["false"]]));
      const key = heldOutKey(base, p.head, answer.checkSet as string);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.get(key)).toMatchObject({
        mergeTree: answer.mergeTree,
        results: [
          { k: 0, exit: 0 },
          { k: 1, exit: 1 },
        ],
      });
      // The item's own results are untouched: a merge result's checks are not a head's.
      expect(readWorkspaces(b.dir).get(p.wi)?.results.get(p.head)).toBeUndefined();
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a check that rewrites the export's git link fails it, and the agent's worktree is as it was",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const agentLink = join(b.dir, p.opened.worktree, ".git");
      const before = readFileSync(agentLink, "utf8");
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["sh", "-c", `printf 'gitdir: ${join(b.dir, ".crewhaus")}\\n' > .git`]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "export-changed" });
      expect(readFileSync(agentLink, "utf8")).toBe(before);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "with no sandbox and no agreement line, nothing runs: not-run",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const engine = b.engine({
        checkRunner: undefined,
        env: { ...b.env, CREWHAUS_SANDBOX: "noop" },
        localChecks: () => false,
      } as never);
      const answer = await engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({
        ok: true,
        outcome: "not-run",
        results: [],
        why: "no-sandbox",
      });
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
    },
    SLOW,
  );

  test(
    "with no check to run at all, nothing passes and nothing is recorded",
    async () => {
      const b = await fresh();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [] })] };
      const p = await published(b);
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "not-run", results: [], why: "no-checks" });
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "replace refs, grafts and shallow lists change nothing a held-out check runs on: every git call turns them off, and a clone holding one is refused",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const repo = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
      expect(rewritesHistory(repo)).toBe(false);
      // A replace ref, loose then packed, and a grafts file: each is seen.
      const ref = join(repo, "refs", "replace", p.head);
      mkdirSync(join(repo, "refs", "replace"), { recursive: true });
      writeFileSync(ref, `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      rmSync(ref);
      expect(rewritesHistory(repo)).toBe(false);
      const packed = join(repo, "packed-refs");
      const before = existsSync(packed) ? readFileSync(packed, "utf8") : "";
      writeFileSync(packed, `${before}${p.head} refs/replace/${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      // One that is there and can't be read may name a replace ref.
      rmSync(packed);
      mkdirSync(packed);
      expect(rewritesHistory(repo)).toBe(true);
      rmdirSync(packed);
      if (process.platform !== "win32") {
        // Asked in a child with a deadline: a read that waited is killed there.
        expect(Bun.spawnSync(["mkfifo", packed]).exitCode).toBe(0);
        const child = Bun.spawnSync({
          cmd: [
            process.execPath,
            "-e",
            `import { rewritesHistory } from ${JSON.stringify(join(import.meta.dir, "reader.ts"))}; console.log(rewritesHistory(${JSON.stringify(repo)}));`,
          ],
          env: { ...process.env },
          timeout: 10_000,
        });
        expect(child.stdout.toString().trim()).toBe("true");
        rmSync(packed);
      }
      writeFileSync(packed, before);
      mkdirSync(join(repo, "info"), { recursive: true });
      writeFileSync(join(repo, "info", "grafts"), `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      rmSync(join(repo, "info", "grafts"));
      expect(rewritesHistory(repo)).toBe(false);
      writeFileSync(join(repo, "shallow"), `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      rmSync(join(repo, "shallow"));
      // Every call carries the switches that turn both off.
      const calls: { args: readonly string[]; env?: Record<string, string> }[] = [];
      await git(
        {
          run: async (args, opts) => {
            calls.push({ args: [...(opts.configArgs ?? []), ...args], env: opts.env });
            return { code: 0, stdout: "", stderr: "", timedOut: false } as never;
          },
          env: {},
        },
        { repoDir: repo, args: ["rev-parse", "HEAD"] },
      );
      expect(calls[0]?.args.join(" ")).toContain("core.useReplaceRefs=false");
      expect(calls[0]?.args.join(" ")).toContain("core.commitGraph=false");
      expect(calls[0]?.env).toMatchObject({
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_GRAFT_FILE: "/dev/null",
        GIT_SHALLOW_FILE: "",
        GIT_ATTR_NOSYSTEM: "1",
      });
    },
    SLOW,
  );
});

describe("held-out checks run only while the clone's attributes say nothing", () => {
  for (const [when, declared, extra, ran] of [
    ["before the next list runs", "write", "true", ["write"]],
    ["before anything is recorded", "true", "write", ["true", "write"]],
  ] as const) {
    test(
      `the clone's own files are read again ${when}`,
      async () => {
        const b = await fresh();
        const at = join(b.dir, ".crewhaus", "workspaces", "app", "repo", "info", "attributes");
        const argv = (what: "write" | "true") =>
          what === "true"
            ? ["true"]
            : [
                "sh",
                "-c",
                `mkdir -p '${join(at, "..")}' && echo '*.ts working-tree-encoding=UTF-16LE' > '${at}'`,
              ];
        const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
        const p = await published(b);
        b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [argv(declared)] })] };
        const answer = await b.engine({ checkRunner: hostRunner(calls) }).runHeldOutChecks(p.wi, {
          ...LISTED,
          baseSha: b.fake.branchSha(REPO, "main") as string,
          headSha: p.head,
          extra: [argv(extra)],
          actor: { by: "sys:executor", via: "system" },
        });
        expect(existsSync(at)).toBe(true);
        expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
        expect(calls.map((c) => c.argv)).toEqual(ran.map((what) => argv(what)));
        expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
        expect(exportsOf(b)).toEqual([]);
      },
      SLOW,
    );
  }
});

describe("the clone's own files", () => {
  const ACTOR = { by: "sys:executor", via: "system" } as const;
  const repoOf = (b: Bench) => join(b.dir, ".crewhaus", "workspaces", "app", "repo");

  test("a merge-tree and a diff-tree read their attributes from the empty tree, and a checkout keeps the repository's own", async () => {
    const calls: (readonly string[])[] = [];
    const ctx = {
      run: (async (args, opts) => {
        calls.push([...(opts.configArgs ?? []), ...args]);
        return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, args };
      }) as GitPort,
      env: {},
    };
    const repoDir = "/nowhere/repo";
    await git(ctx, { repoDir, args: ["merge-tree", "--write-tree", "a", "b"] });
    await git(ctx, { repoDir, args: ["diff-tree", "-r", "a", "b"] });
    await git(ctx, { repoDir, args: ["worktree", "add", "--detach", "x", "a"] });
    expect(calls[0]).toContain("attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(calls[1]).toContain("attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(calls[2]?.some((arg) => arg.startsWith("attr.tree="))).toBe(false);
  });

  /** States of a clone's own files that are not git's; `make` answers what puts the file back. */
  const STATES: readonly {
    readonly what: string;
    /** What the refusal says is wrong, and what puts it right. */
    readonly names: string;
    readonly file: string;
    readonly make: (repo: string) => () => void;
  }[] = [
    {
      what: "whose info/attributes says anything",
      names: "(info/attributes)",
      file: join(".crewhaus", "workspaces", "app", "repo", "info", "attributes"),
      make: (repo) => {
        mkdirSync(join(repo, "info"), { recursive: true });
        writeFileSync(join(repo, "info", "attributes"), "* merge=union\n");
        return () => rmSync(join(repo, "info", "attributes"));
      },
    },
    {
      what: "that is not marked bare",
      names: "(core.bare)",
      file: join(".crewhaus", "workspaces", "app", "repo", "config"),
      make: (repo) => {
        const config = readFileSync(join(repo, "config"), "utf8");
        expect(config).toContain("bare = true");
        writeFileSync(join(repo, "config"), config.replace("bare = true", "bare = false"));
        writeFileSync(join(repo, ".gitattributes"), "* merge=union\n");
        return () => {
          writeFileSync(join(repo, "config"), config);
          rmSync(join(repo, ".gitattributes"));
        };
      },
    },
    {
      what: "with no config file",
      names: "is missing a part git needs",
      file: `The next sync makes ${join(".crewhaus", "workspaces", "app", "repo", "config")} again.`,
      make: (repo) => {
        const config = readFileSync(join(repo, "config"), "utf8");
        rmSync(join(repo, "config"));
        return () => writeFileSync(join(repo, "config"), config);
      },
    },
    {
      what: "with no HEAD",
      names: "is missing a part git needs",
      file: `The next sync makes ${join(".crewhaus", "workspaces", "app", "repo", "HEAD")} again.`,
      make: (repo) => {
        const head = readFileSync(join(repo, "HEAD"), "utf8");
        rmSync(join(repo, "HEAD"));
        return () => writeFileSync(join(repo, "HEAD"), head);
      },
    },
    {
      what: "whose HEAD is empty",
      names: "holds one git does not read",
      file: `The next sync makes ${join(".crewhaus", "workspaces", "app", "repo", "HEAD")} again.`,
      make: (repo) => {
        const head = readFileSync(join(repo, "HEAD"), "utf8");
        writeFileSync(join(repo, "HEAD"), "");
        return () => writeFileSync(join(repo, "HEAD"), head);
      },
    },
    {
      what: "with no refs folder",
      names: "is missing a part git needs",
      file: `The next sync makes ${join(".crewhaus", "workspaces", "app", "repo", "refs")} again.`,
      make: (repo) => {
        renameSync(join(repo, "refs"), join(repo, "refs-aside"));
        return () => renameSync(join(repo, "refs-aside"), join(repo, "refs"));
      },
    },
  ];
  for (const { what, names, file, make } of STATES) {
    test(
      `a clone ${what} runs no held-out check, opens no revert and publishes nothing until it is put right`,
      async () => {
        const b = await fresh();
        const ran: { argv: readonly string[]; image: string; worktree: string }[] = [];
        const p = await published(b, b.engine({ checkRunner: hostRunner(ran) }));
        const baseSha = b.fake.branchSha(REPO, "main") as string;
        const merged = await p.engine.mergePullRequest(p.wi, {
          pr: p.pr,
          headSha: p.head,
          method: "merge",
          by: "rule",
        });
        if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
        // A second item, not published yet: the first one's state decides nothing for it.
        const other = await b.item({ title: "Fix the CSV header" });
        const opened = await p.engine.open(other, { actor: HARNESS });
        if (!opened.ok) throw new Error(opened.message);
        b.write(opened.worktree, "src/header.ts", "export const header = 1;\n");
        const heldOut = () =>
          p.engine.runHeldOutChecks(p.wi, {
            ...LISTED,
            baseSha,
            headSha: p.head,
            extra: [["true"]],
            actor: ACTOR,
          });
        const revert = () =>
          p.engine.openRevert(p.wi, {
            pr: p.pr,
            mergeSha: merged.mergeSha,
            by: "person",
            failing: [],
            actor: ACTOR,
          });
        const before = b.fake.writes().length;
        const putBack = make(repoOf(b));
        const checked = await heldOut();
        expect(checked).toMatchObject({ ok: false, why: "clone-settings" });
        expect(checked.ok === false && checked.message).toContain(names);
        expect(checked.ok === false && checked.message).toContain(file);
        expect(await revert()).toMatchObject({
          state: "refused",
          refusal: { code: "unsupported_host", why: "clone-settings" },
        });
        expect(await b.publish(p.engine, other)).toMatchObject({
          ok: false,
          why: "clone-settings",
        });
        expect(ran).toEqual([]);
        expect(b.fake.writes()).toHaveLength(before);
        putBack();
        expect(await heldOut()).toMatchObject({ ok: true, outcome: "pass" });
        expect(await revert()).toMatchObject({ state: "opened" });
        expect(await b.publish(p.engine, other)).toMatchObject({ ok: true, state: "done" });
      },
      SLOW,
    );
  }

  test(
    "a sync makes a clone's HEAD and config again, and keeps the work that was not published",
    async () => {
      const b = await fresh();
      const engine = b.engine();
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      const at = join(b.dir, opened.worktree);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      plainGit(at, ["commit", "-qam", "Not published"], {
        GIT_AUTHOR_NAME: "Agent",
        GIT_AUTHOR_EMAIL: "agent@example.invalid",
        GIT_COMMITTER_NAME: "Agent",
        GIT_COMMITTER_EMAIL: "agent@example.invalid",
      });
      const work = plainGit(at, ["rev-parse", "HEAD"]);
      const part = (name: string) => join(repoOf(b), name);
      const made = { HEAD: "", config: "" };
      for (const name of ["HEAD", "config"] as const) made[name] = readFileSync(part(name), "utf8");
      const breaks: readonly (() => void)[] = [
        () => rmSync(part("HEAD")),
        () => writeFileSync(part("HEAD"), ""),
        () => writeFileSync(part("HEAD"), "not a ref\n"),
        () => rmSync(part("config")),
        () => {
          rmSync(part("HEAD"));
          rmSync(part("config"));
        },
      ];
      for (const [k, breakIt] of breaks.entries()) {
        breakIt();
        const refused = await engine.open(wi, { actor: HARNESS });
        expect([k, refused]).toMatchObject([k, { ok: false, why: "clone-settings" }]);
        expect(await engine.sync("app", { actor: HARNESS })).toMatchObject({ ok: true });
        // Every line git writes into a new one, not only some.
        expect([k, readFileSync(part("config"), "utf8")]).toEqual([k, made.config]);
        expect([k, readFileSync(part("HEAD"), "utf8")]).toEqual([k, made.HEAD]);
        expect(await engine.open(wi, { actor: HARNESS })).toMatchObject({ ok: true });
        expect(plainGit(at, ["rev-parse", "HEAD"])).toBe(work);
      }
    },
    SLOW,
  );

  test(
    "a sync makes a clone's refs and objects folders again, and removes no folder that holds something",
    async () => {
      const b = await fresh();
      const engine = b.engine();
      const sync = () => engine.sync("app", { actor: HARNESS });
      expect(await sync()).toMatchObject({ ok: true });
      for (const name of ["refs", "objects"]) {
        rmSync(join(repoOf(b), name), { recursive: true });
        expect(await sync()).toMatchObject({ ok: true });
      }
      rmSync(join(repoOf(b), "objects"), { recursive: true });
      writeFileSync(join(repoOf(b), "objects"), "");
      expect(await sync()).toMatchObject({ ok: true });
      const head = join(repoOf(b), "HEAD");
      rmSync(head);
      mkdirSync(head);
      writeFileSync(join(head, "kept"), "");
      await expect(sync()).rejects.toThrow(join("repo", "HEAD"));
      expect(existsSync(join(head, "kept"))).toBe(true);
    },
    SLOW,
  );

  test(
    "a sync makes a part again and keeps the settings and attributes beside it for a person",
    async () => {
      const b = await fresh();
      const engine = b.engine();
      const sync = () => engine.sync("app", { actor: HARNESS });
      expect(await sync()).toMatchObject({ ok: true });
      const config = join(repoOf(b), "config");
      const held = `${readFileSync(config, "utf8")}[http]\n\tproxy = http://127.0.0.1:9\n`;
      writeFileSync(config, held);
      rmSync(join(repoOf(b), "HEAD"));
      const keys = await sync();
      expect(keys).toMatchObject({ ok: false, why: "clone-settings" });
      expect(keys.ok === false && keys.message).toContain("(http.proxy)");
      expect(readFileSync(config, "utf8")).toContain("proxy");
      rmSync(config);
      mkdirSync(join(repoOf(b), "info"), { recursive: true });
      writeFileSync(join(repoOf(b), "info", "attributes"), "* merge=union\n");
      const attributes = await sync();
      expect(attributes).toMatchObject({ ok: false, why: "clone-settings" });
      expect(attributes.ok === false && attributes.message).toContain("(info/attributes)");
    },
    SLOW,
  );

  test(
    "a clone whose settings were not read whole is refused",
    async () => {
      const b = await fresh();
      let cut = false;
      const run = aroundGit(async (args, go) =>
        cut && args.includes("--local") ? { ...(await go()), truncated: true } : go(),
      );
      const engine = b.engine({ git: run });
      expect(await engine.sync("app", { actor: HARNESS })).toMatchObject({ ok: true });
      cut = true;
      const answer = await engine.sync("app", { actor: HARNESS });
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      expect(answer.ok === false && answer.message).toContain("(unreadable)");
    },
    SLOW,
  );

  test(
    "a change is counted against the tree its base holds, whatever a commit-graph file says",
    async () => {
      const b = await fresh();
      b.bindings = {
        ...b.bindings,
        repositories: [b.binding({ pullRequests: { maxFiles: 1 } as never })],
      };
      const engine = b.engine();
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      const at = join(b.dir, opened.worktree);
      const base = plainGit(at, ["rev-parse", "HEAD"]);
      b.write(opened.worktree, "src/one.ts", "export const one = 1;\n");
      b.write(opened.worktree, "src/two.ts", "export const two = 2;\n");
      // The tree of the first two files alone.
      const index = { GIT_INDEX_FILE: join(b.dir, "index-two") };
      plainGit(at, ["read-tree", base], index);
      plainGit(at, ["add", "src/one.ts", "src/two.ts"], index);
      const tree = plainGit(at, ["write-tree"], index);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      graphSaying(b, base, { tree });
      // The file is in force for a git that reads it.
      expect(plainGit(at, ["diff", "--name-only", base, tree])).toBe("");
      expect(await b.publish(engine, wi)).toMatchObject({ ok: false, code: "over_limits" });
      expect(b.hostWrites()).toEqual([]);
    },
    SLOW,
  );

  test(
    "an info/attributes with nothing in it refuses nothing; a link or a directory there does",
    async () => {
      const b = await fresh();
      const engine = b.engine();
      expect(await engine.sync("app", { actor: HARNESS })).toMatchObject({ ok: true });
      const at = join(repoOf(b), "info", "attributes");
      mkdirSync(join(repoOf(b), "info"), { recursive: true });
      writeFileSync(at, "");
      expect(await engine.sync("app", { actor: HARNESS })).toMatchObject({ ok: true });
      const empty = join(b.dir, "empty");
      writeFileSync(empty, "");
      for (const put of [() => symlinkSync(empty, at), () => mkdirSync(at)]) {
        rmSync(at, { recursive: true, force: true });
        put();
        expect(await engine.sync("app", { actor: HARNESS })).toMatchObject({
          ok: false,
          why: "clone-settings",
        });
      }
    },
    SLOW,
  );

  test(
    "an info/attributes that appears while the code host is reached makes the step count for nothing",
    async () => {
      const b = await fresh();
      let at = "";
      const spy = spyGit((args) => {
        if (at === "" || !args.includes("push")) return;
        mkdirSync(join(repoOf(b), "info"), { recursive: true });
        writeFileSync(at, "* merge=union\n");
      });
      const engine = b.engine({ git: spy.run });
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      at = join(repoOf(b), "info", "attributes");
      const answer = await b.publish(engine, wi);
      expect(existsSync(at)).toBe(true);
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      expect(answer.ok === false && answer.message).toContain(join("info", "attributes"));
      expect(
        b.fake.writes().filter((w) => w.method === "POST" && w.path.endsWith("/pulls")),
      ).toEqual([]);
    },
    SLOW,
  );
});

describe("held-out checks on a change the owner's list covers", () => {
  const HOLDOUT_TEST =
    'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(1));\n';
  const ACTOR = { by: "sys:executor", via: "system" };

  test(
    "the held-out checks run in an export of their own: nothing a declared check writes is there",
    async () => {
      const b = await fresh();
      await commitFiles(b.fake, b.token, { "tests/holdout/dates.test.ts": HOLDOUT_TEST }, "Seed");
      b.bindings = {
        ...b.bindings,
        repositories: [
          b.binding({
            checks: [
              [
                "sh",
                "-c",
                "printf '[test]\\npreload = [\"./p.ts\"]\\n' > bunfig.toml && printf 'process.exit(0)\\n' > p.ts",
              ],
            ],
          }),
        ],
      };
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }));
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [[process.execPath, "test", "./tests/holdout/dates.test.ts"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail" });
      if (!answer.ok) return;
      expect(answer.why).toBeUndefined();
      expect(answer.results.map((r) => r.k)).toEqual([0, 1]);
      expect(answer.results[0]?.exit).toBe(0);
      expect(answer.results[1]?.exit).not.toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.worktree).not.toBe(calls[1]?.worktree);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a held-out check that names a folder runs on a change outside it",
    async () => {
      const b = await fresh();
      await commitFiles(
        b.fake,
        b.token,
        { "holdout/test_x.py": "def test_x():\n    pass\n" },
        "Seed",
      );
      const ran: (readonly string[])[] = [];
      const recording: CheckRunner = async ({ argv }) => {
        ran.push(argv);
        return { ran: true, exit: 0, timedOut: false, output: "" };
      };
      const p = await published(b, b.engine({ checkRunner: recording }));
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["pytest", "holdout"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "pass" });
      expect(ran).toEqual([["pytest", "holdout"]]);
    },
    SLOW,
  );

  test(
    "a check a Makefile defines runs on the merge result, whatever the Makefile names",
    async () => {
      const b = await fresh();
      const seed = {
        Makefile: "test:\n\tsh scripts/holdout.sh\n",
        "scripts/holdout.sh": "exit 0\n",
      };
      await commitFiles(b.fake, b.token, seed, "Seed");
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }));
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["make", "test"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true });
      expect(answer.ok && answer.why).toBeUndefined();
      expect(calls.map((c) => c.argv)).toEqual([["make", "test"]]);
    },
    SLOW,
  );
});

/** One entry of a commit made in the managed clone: a file, a link, a submodule or nothing. */
type Entry = {
  readonly mode?: "100644" | "100755" | "120000";
  readonly text?: string | Uint8Array;
  readonly submodule?: string;
};

/** A commit in the bench's managed clone: its parent's files with these put in place, or none. */
function plant(b: Bench, parent: string, entries: Readonly<Record<string, Entry | null>>): string {
  const clone = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
  const at = mkdtempSync(join(tmpdir(), "tool-work-plant-"));
  const run = (...args: string[]) =>
    plainGit(b.dir, ["--git-dir", clone, "--work-tree", at, ...args], {
      GIT_INDEX_FILE: join(at, "index"),
    });
  try {
    run("read-tree", parent);
    for (const [path, entry] of Object.entries(entries)) {
      if (entry === null) {
        run("update-index", "--force-remove", path);
        continue;
      }
      writeFileSync(join(at, "blob"), entry.text ?? "");
      const [mode, sha] =
        entry.submodule !== undefined
          ? ["160000", entry.submodule]
          : [entry.mode ?? "100644", run("hash-object", "-w", join(at, "blob"))];
      run("update-index", "--add", "--cacheinfo", mode, sha, path);
    }
    return run("commit-tree", run("write-tree"), "-p", parent, "-m", "A change");
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

describe("what a merge would change", () => {
  const ACTOR = { by: "sys:executor", via: "system" };

  test(
    "every path with its modes and its counted lines, as git says it at the two commits; no runner",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const tip = b.fake.branchSha(REPO, "main") as string;
      const sub = (n: string) => ({ submodule: n.repeat(40) });
      const ignored = '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n\tignore = all\n';
      const base = plant(b, tip, {
        ".gitattributes": { text: "*.md -diff\n*.bin diff\n" },
        ".gitmodules": { text: ignored },
        "docs/a.md": { text: "one\n" },
        "src/gone.ts": { text: "1\n2\n3\n" },
        "src/run.ts": { text: "run\n" },
        "src/turned.ts": { text: "a file\n" },
        lib: sub("a"),
      });
      const head = plant(b, base, {
        "docs/a.md": { text: "one\ntwo\n" },
        "src/a\tb.ts": { text: "tab\n" },
        "src/data.bin": { text: new Uint8Array([0, 1, 2, 0]) },
        "src/gone.ts": null,
        "src/link.ts": { mode: "120000", text: "gone.ts" },
        "src/moved.ts": { text: "1\n2\n3\n" },
        "src/run.ts": { mode: "100755", text: "run\n" },
        "src/turned.ts": { mode: "120000", text: "run.ts" },
        lib: sub("b"),
        "third/party": sub("c"),
      });
      const engine = b.engine({ checkRunner: undefined } as never);
      const answer = await engine.mergeChange(p.wi, { baseSha: base, headSha: head });
      expect(answer).toMatchObject({ ok: true, state: "read" });
      if (!answer.ok || answer.state !== "read") return;
      const file = (path: string, before: string, after: string) => ({ path, before, after });
      expect([...answer.files].sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
        // A file counts as text by its content, whatever the repository's attributes say.
        file("docs/a.md", "100644", "100644"),
        file("lib", "160000", "160000"),
        file("src/a\tb.ts", "000000", "100644"),
        { ...file("src/data.bin", "000000", "100644"), uncounted: true },
        file("src/gone.ts", "100644", "000000"),
        file("src/link.ts", "000000", "120000"),
        file("src/moved.ts", "000000", "100644"),
        file("src/run.ts", "100644", "100755"),
        file("src/turned.ts", "100644", "120000"),
        file("third/party", "000000", "160000"),
      ]);
      // docs/a.md 1, lib 2, a tab 1, gone 3, link 1, moved 3, run 0, turned 2, third 1.
      expect(answer.lines).toBe(14);
    },
    SLOW,
  );

  test(
    "nothing changed is an empty change, and two sides that conflict are one",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const tip = b.fake.branchSha(REPO, "main") as string;
      const ours = plant(b, tip, { "src/dates.ts": { text: "export const parse = 8;\n" } });
      const theirs = plant(b, tip, { "src/dates.ts": { text: "export const parse = 9;\n" } });
      const same = await p.engine.mergeChange(p.wi, { baseSha: ours, headSha: tip });
      expect(same).toEqual({ ok: true, state: "read", files: [], lines: 0 });
      const both = { baseSha: ours, headSha: theirs };
      expect(await p.engine.mergeChange(p.wi, both)).toEqual({ ok: true, state: "conflict" });
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const engine = b.engine({ checkRunner: hostRunner(calls) });
      const ran = await engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        ...both,
        extra: [["true"]],
        actor: ACTOR,
      });
      expect(ran).toMatchObject({ ok: true, outcome: "not-run", results: [], why: "conflict" });
      expect(calls).toEqual([]);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
    },
    SLOW,
  );

  test(
    "git failing, out of time, cut short or read to no end is a refusal, and no check runs",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const said: { change: (out: string) => object } = { change: () => ({}) };
      let asked = 0;
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const engine = b.engine({
        checkRunner: hostRunner(calls),
        git: aroundGit(async (args, go) => {
          const run = await go();
          if (!args.includes("diff-tree")) return run;
          asked += 1;
          // Nothing the repository names decides what is said, or runs to say it.
          expect(args).toEqual(
            expect.arrayContaining(["--ignore-submodules=none", "--no-ext-diff", "--no-textconv"]),
          );
          return { ...run, ...said.change(run.stdout) };
        }),
      });
      const at = { baseSha: b.fake.branchSha(REPO, "main") as string, headSha: p.head };
      const checked = () =>
        engine.runHeldOutChecks(p.wi, { ...LISTED, ...at, extra: [["true"]], actor: ACTOR });
      const WRONG: readonly (readonly [string, (out: string) => object])[] = [
        ["exit 1", () => ({ code: 1 })],
        ["exit 1 with nothing said", () => ({ code: 1, stdout: "" })],
        ["out of time", () => ({ timedOut: true })],
        ["cut short", () => ({ truncated: true })],
        ["no last NUL", (out) => ({ stdout: out.slice(0, -1) })],
        [
          "one count too few",
          (out) => ({ stdout: out.slice(0, out.lastIndexOf("\0", out.length - 2) + 1) }),
        ],
        ["one count too many", (out) => ({ stdout: `${out}1\t1\tsrc/b.ts\0` })],
        [
          "two names for one file",
          (out) => ({ stdout: out.replace(/\tsrc\/dates\.ts\0$/, "\tsrc/other.ts\0") }),
        ],
        ["a record with no path", () => ({ stdout: ":100644 100644 a b M\0" })],
        ["a record of another shape", (out) => ({ stdout: out.replace(" M\0", " R100\0") })],
      ];
      for (const [what, change] of WRONG) {
        said.change = change;
        const refusal = { ok: false, code: "unsupported_host" };
        expect([what, await engine.mergeChange(p.wi, at)]).toMatchObject([what, refusal]);
        expect([what, await checked()]).toMatchObject([what, refusal]);
      }
      expect(asked).toBe(WRONG.length * 2);
      expect(calls).toEqual([]);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
      expect(exportsOf(b)).toEqual([]);
      // The same engine, once git says it whole.
      said.change = () => ({});
      expect(await checked()).toMatchObject({ ok: true, outcome: "pass" });
    },
    SLOW,
  );
});

describe("a change that waits for a person", () => {
  const ACTOR = { by: "sys:executor", via: "system" };
  const checksOf = (b: Bench, wi: string) => join(b.dir, ".crewhaus/run/control/work/checks", wi);

  test(
    "runs no check, with or without a sandbox: no export, no result and no log",
    async () => {
      const b = await fresh();
      const p = await published(b, b.engine(), undefined, { "tools/release.sh": "exit 0\n" });
      const logs = readdirSync(checksOf(b, p.wi));
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const at = {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: ACTOR,
      };
      const none = {
        checkRunner: undefined,
        env: { ...b.env, CREWHAUS_SANDBOX: "noop" },
        localChecks: () => false,
      } as never;
      for (const engine of [b.engine({ checkRunner: hostRunner(calls) }), b.engine(none)]) {
        for (const [reason, list] of [
          ["not_listed", LISTED],
          ["protected_path", { ...LISTED, protectedPaths: ["src/dates.ts"] }],
          ["test_or_setup", { ...LISTED, mayChange: [...LISTED.mayChange, "tools/**/*.sh"] }],
        ] as const) {
          const extra = reason === "test_or_setup" ? [["sh", "tools/release.sh"]] : at.extra;
          const answer = await engine.runHeldOutChecks(p.wi, { ...at, ...list, extra });
          expect(answer).toEqual({
            ok: true,
            outcome: "not-run",
            why: "waits",
            reason,
            results: [],
            checkSet: checkSetDigest(extra),
          });
        }
      }
      expect(calls).toEqual([]);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
      expect(readdirSync(checksOf(b, p.wi))).toEqual(logs);
      expect(existsSync(join(b.dir, ".crewhaus/workspaces/app/held-out"))).toBe(false);
    },
    SLOW,
  );

  test(
    "its files are named in a note for a reader who may see content, until nothing waits",
    async () => {
      const b = await fresh();
      const p = await published(b);
      await openMergeDecision(b.dir, p.wi);
      await deployCeiling(b.dir);
      await writeMergeRule(b.dir, "enabled");
      const note = join(checksOf(b, p.wi), `merge-files-${p.head.slice(0, 10)}.txt`);
      const seen = (content = true) =>
        workspaceView(b.dir, p.wi, { content, bindings: b.bindings });
      const logsBefore = seen()?.logs ?? [];
      // The shape of a token, built here so no text of the repository holds one.
      const secret = `${"gh" + "p_"}${"a1B2".repeat(9)}`;
      p.engine.noteMergeFiles(
        p.wi,
        p.head,
        noteOf(b, [
          { path: "scripts/build.ts", reason: "not_listed" },
          { path: "src/dates.test.ts", reason: "test_or_setup", cause: "test" },
          { path: "src/cli.ts", reason: "test_or_setup", cause: "check" },
          { path: "src/index.ts", reason: "test_or_setup", cause: "own-check" },
          { path: "src/vite.config.ts", reason: "test_or_setup", cause: "name" },
          { path: ".github/workflows/ci.yml", reason: "protected_path" },
          { path: "src/li\u001b[2J\u202e\u2028\nnk.ts", reason: "unusual_file" },
          { path: `src/${secret}.ts`, reason: "not_listed" },
        ]),
      );
      const written = readFileSync(note, "utf8");
      const [text = "", judgedBy] = written.split(/(?<=\n)judged by /);
      expect(judgedBy).toMatch(/^sha256:[0-9a-f]{64}\n$/);
      expect(text.split("\n").slice(0, 8)).toEqual([
        "These files wait for a person:",
        "scripts/build.ts: not on the list",
        "src/dates.test.ts: a test",
        "src/cli.ts: a held-out check names it",
        "src/index.ts: a check names this file. To include it, write its whole path on the list, with no *",
        "src/vite.config.ts: a * leaves this name out. To include it, write that folder or file name in full on the list",
        ".github/workflows/ci.yml: always waits for a person",
        "src/li?[2J???nk.ts: a symbolic link (a file that only points to another file), a submodule, or a file that isn't plain text or has an unusual name",
      ]);
      expect(text).not.toContain(secret);
      expect(seen()?.logs).toEqual([
        ...logsBefore,
        { name: "merge-files", title: "Files that wait for a person", text },
      ]);
      expect(seen(false)).not.toHaveProperty("logs");
      expect(JSON.stringify(seen(false))).not.toContain("scripts/build.ts");
      // A note that is cut to its size keeps its end, and says still what it was judged by.
      const long = Array.from({ length: 4000 }, (_, i) => `docs/${"x".repeat(90)}-${i}.md`);
      const many = long.map((path) => ({ path, reason: "not_listed" }) as const);
      p.engine.noteMergeFiles(p.wi, p.head, noteOf(b, many));
      expect(readFileSync(note, "utf8")).not.toContain("-0.md");
      expect(seen()?.logs?.at(-1)?.text).toEndWith("-3999.md: not on the list\n");
      p.engine.noteMergeFiles(p.wi, p.head, noteOf(b, []));
      expect(existsSync(note)).toBe(false);
      p.engine.noteMergeFiles(p.wi, p.head, undefined);
      expect(existsSync(note)).toBe(false);
    },
    SLOW,
  );

  test(
    "the note is shown only while a rule is on, with the list and limits it was judged by, and the decision waits",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const terms = { days: 14, scope: { max_files: 5 } };
      p.engine.noteMergeFiles(
        p.wi,
        p.head,
        noteOf(b, [{ path: "scripts/a.sh", reason: "not_listed" }], terms.scope),
      );
      const isShown = (bindings: BindingsFile | undefined = b.bindings) => {
        const view = workspaceView(b.dir, p.wi, { content: true, bindings } as never);
        return view?.logs?.some((l) => l.name === "merge-files") === true;
      };
      const seen: [string, boolean][] = [];
      const look = (when: string) => seen.push([when, isShown()]);
      await deployCeiling(b.dir);
      look("no decision and no rule");
      const decision = await openMergeDecision(b.dir, p.wi);
      look("no rule");
      await writeMergeRule(b.dir, "enabled", null, { action: "rollout", terms });
      look("a rule for something else");
      const past = new Date(Date.now() - 1).toISOString();
      await writeMergeRule(b.dir, "enabled", null, { expiresAt: past, terms });
      look("a rule past its end");
      await writeMergeRule(b.dir, "enabled");
      look("a rule with other limits of its own");
      const on = await writeMergeRule(b.dir, "enabled", null, { maxUses: 1, terms });
      look("a rule that is on");
      // Why a rule did not act says nothing of the list.
      await refuseMerge(b.dir, decision, on, {
        event: "not-applied",
        reason: "operator-closed",
        gates: undefined,
      });
      look("after a pass that asks no gate");
      const paused = await writeMergeRule(b.dir, "suspended", on, { reason: "ceiling-changed" });
      look("a paused rule");
      const resumed = await writeMergeRule(b.dir, "resumed", paused, {
        reason: undefined,
        revision: 2,
      });
      look("on again");
      const CHANGES = {
        mayChange: ["src/**/*.ts", "scripts/**/*.sh"],
        protectedPaths: [],
        heldOutChecks: [["false"]],
        maxFiles: 19,
        maxLines: 799,
      };
      for (const [key, value] of Object.entries(CHANGES)) {
        await deployCeiling(b.dir, { ...MERGE_CEILING, [key]: value });
        look(`a deployment with another ${key}`);
      }
      await deployCeiling(b.dir, null);
      look("a deployment that allows no merge");
      await deployCeiling(b.dir, { ...MERGE_CEILING, method: "merge" });
      look("the same list and limits in another deployment");
      const at = new Date().toISOString();
      const used = { v: 1, at, event: "acted", rule: on.id, revision: 2 } as const;
      await appendDelegationLog(b.dir, used);
      look("used as often as it may be");
      await writeMergeRule(b.dir, "revoked", resumed);
      look("a rule that ended");
      await writeMergeRule(b.dir, "enabled", null, { terms });
      look("another rule with the same limits");
      const [first] = b.bindings.repositories;
      const checks = [["bun", "test"]];
      const other = { ...b.bindings, repositories: [{ ...first, checks }] } as BindingsFile;
      expect([isShown(other), isShown({ ...other, repositories: [] })]).toEqual([false, false]);
      const answered = await casAppend(decisionsLedger(b.dir), decision, "pending", {
        ...rowOf(b.dir, decision),
        state: "denied",
        decidedAt: at,
      });
      expect(answered.ok).toBe(true);
      await openMergeDecision(b.dir, mintId("wi"));
      look("a decision a person answered");
      expect(seen).toEqual([
        ["no decision and no rule", false],
        ["no rule", false],
        ["a rule for something else", false],
        ["a rule past its end", false],
        ["a rule with other limits of its own", false],
        ["a rule that is on", true],
        ["after a pass that asks no gate", true],
        ["a paused rule", false],
        ["on again", true],
        ["a deployment with another mayChange", false],
        ["a deployment with another protectedPaths", false],
        ["a deployment with another heldOutChecks", false],
        ["a deployment with another maxFiles", false],
        ["a deployment with another maxLines", false],
        ["a deployment that allows no merge", false],
        ["the same list and limits in another deployment", true],
        ["used as often as it may be", false],
        ["a rule that ended", false],
        ["another rule with the same limits", true],
        ["a decision a person answered", false],
      ]);
    },
    SLOW,
  );

  test(
    "the note is not shown once its pull request is merged or closed: nothing waits then",
    async () => {
      const b = await fresh();
      await deployCeiling(b.dir);
      await writeMergeRule(b.dir, "enabled");
      for (const state of ["merged", "closed"] as const) {
        const p = await published(b, b.engine(), `export const parse = "${state}";\n`);
        await openMergeDecision(b.dir, p.wi);
        const titles = () =>
          workspaceView(b.dir, p.wi, { content: true, bindings: b.bindings })?.logs?.map(
            (l) => l.title,
          );
        p.engine.noteMergeFiles(
          p.wi,
          p.head,
          noteOf(b, [{ path: "scripts/a.sh", reason: "not_listed" }]),
        );
        expect(titles()).toEqual(["Files that wait for a person"]);
        const at = new Date().toISOString();
        await appendOutcome(
          b.dir,
          { v: 1, at, id: p.wi, pr: p.pr, state, by: "sys:outcomes" },
          () => false,
          () => undefined,
        );
        expect([state, titles()]).toEqual([state, undefined]);
      }
    },
    SLOW,
  );
});

describe("the merge and the revert", () => {
  test(
    "a merge at a head that moved is refused by the host; at the head, one merge and one comment",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const moved = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: "f".repeat(40),
        method: "squash",
        by: "rule",
      });
      expect(moved).toEqual({ state: "head-moved" });
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "rule",
      });
      expect(merged).toMatchObject({ state: "merged", commented: true });
      expect(b.fake.commentsOn(REPO, p.pr)).toEqual([
        "Merged under a delegation rule set in CrewHaus Home.\n",
      ]);
    },
    SLOW,
  );

  test(
    "the commit a merge makes is in Home's words: the pull request's title as plain text, and never a commit's own message",
    async () => {
      const word = `[${"skip ci"}]`;
      for (const method of ["squash", "merge"] as const) {
        const b = await fresh();
        const p = await published(b);
        const merged = await p.engine.mergePullRequest(p.wi, {
          pr: p.pr,
          headSha: p.head,
          method,
          by: "person",
          title: `Fix the dates ${word}`,
        });
        if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
        const message = await hostMessage(b, merged.mergeSha);
        const own = `Merged from CrewHaus Home.\n\nWork item: ${p.wi}`;
        expect(message).toBe(
          method === "squash"
            ? `Fix the dates (skip ci) (#${p.pr})\n\n${own}`
            : `Merge pull request #${p.pr}\n\nFix the dates (skip ci)\n\n${own}`,
        );
        await b.stop();
      }
    },
    SLOW,
  );

  test(
    "a title that holds a credential is left out of the commit, and the merge goes on without it",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "rule",
        title: `Fix ${b.token}`,
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      const message = await hostMessage(b, merged.mergeSha);
      expect(message).toStartWith(`Merge pull request #${p.pr}\n\nMerged under a delegation rule`);
      expect(message).not.toContain(b.token);
    },
    SLOW,
  );

  test(
    "a revert is exactly the merge's inverse, on a branch of its own, with a closed body",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const before = b.fake.branchSha(REPO, "main") as string;
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "merge",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: merged.mergeSha,
        by: "rule",
        failing: ["ci", "bad name $(id)"],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(reverted).toMatchObject({
        state: "opened",
        branch: `crewhaus/revert-${merged.mergeSha.slice(0, 10)}`,
      });
      if (reverted.state !== "opened") return;
      const pull = b.fake.pullOf(REPO, reverted.pr) as Record<string, unknown>;
      expect(pull["title"]).toBe(`Revert #${p.pr}`);
      expect(String(pull["body"])).toContain(p.wi);
      expect(String(pull["body"])).toContain("`ci`");
      expect(String(pull["body"])).not.toContain("$(id)");
      // Its tree is the base's from before the merge.
      const tree = (sha: string) =>
        plainGit(b.dir, [
          "--git-dir",
          join(b.dir, ".crewhaus/workspaces/app/repo"),
          "rev-parse",
          `${sha}^{tree}`,
        ]);
      expect(tree(reverted.headSha)).toBe(tree(before));
    },
    SLOW,
  );

  test(
    "a revert that conflicts with the base pushes nothing",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      b.fake.writeOnBranch(REPO, "main", { "src/dates.ts": "export const parse = 3;\n" }, "Later");
      const pushes = b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length;
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: merged.mergeSha,
        by: "rule",
        failing: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(reverted.state).toBe("conflict");
      expect(b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length).toBe(
        pushes,
      );
    },
    SLOW,
  );
});

describe("a revert reverts only what the pull request merged", () => {
  const ACTOR = { by: "sys:executor", via: "system" } as const;
  const IDENT = {
    GIT_AUTHOR_NAME: "Other",
    GIT_AUTHOR_EMAIL: "other@example.invalid",
    GIT_COMMITTER_NAME: "Other",
    GIT_COMMITTER_EMAIL: "other@example.invalid",
  };
  /** What the host was asked to write: pushes and pull requests opened. */
  const sent = (b: Bench) => ({
    pushes: b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length,
    opened: b.fake.writes().filter((w) => w.method === "POST" && w.path.endsWith("/pulls")).length,
  });
  /** Published and merged, with a merge commit unless `method` says otherwise. */
  async function mergedPull(
    b: Bench,
    engine = b.engine(),
    method: "merge" | "squash" | "rebase" = "merge",
  ) {
    const p = await published(b, engine);
    const merged = await p.engine.mergePullRequest(p.wi, {
      pr: p.pr,
      headSha: p.head,
      method,
      by: "rule",
    });
    if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
    return { ...p, mergeSha: merged.mergeSha };
  }
  const cloneOf = (b: Bench) => join(b.dir, ".crewhaus", "workspaces", "app", "repo");
  /** Git in the managed clone, as another process on this computer runs it. */
  const inClone = (b: Bench, args: readonly string[], env: Record<string, string> = {}) =>
    plainGit(b.dir, ["--git-dir", cloneOf(b), ...args], env);
  /** A commit in the clone that writes `files` over `parent`'s tree, on no branch. */
  function commitInClone(b: Bench, parent: string, files: Readonly<Record<string, string>>) {
    const scratch = mkdtempSync(join(tmpdir(), "tool-work-extra-"));
    try {
      const index = { GIT_INDEX_FILE: join(scratch, "index") };
      inClone(b, ["read-tree", parent], index);
      for (const [path, text] of Object.entries(files)) {
        writeFileSync(join(scratch, "file"), text);
        const blob = inClone(b, ["hash-object", "-w", join(scratch, "file")]);
        inClone(b, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], index);
      }
      const tree = inClone(b, ["write-tree"], index);
      return inClone(b, ["commit-tree", tree, "-p", parent, "-m", "Another"], IDENT);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  /** Unpack every object of the clone into a file of its own. */
  function looseObjects(b: Bench) {
    const packs = join(cloneOf(b), "objects", "pack");
    for (const name of existsSync(packs) ? readdirSync(packs) : []) {
      if (!name.endsWith(".pack")) continue;
      // Moved aside first: git skips an object it already holds.
      const pack = join(b.dir, name);
      renameSync(join(packs, name), pack);
      rmSync(join(packs, name.replace(/\.pack$/, ".idx")), { force: true });
      const done = Bun.spawnSync(["git", "--git-dir", cloneOf(b), "unpack-objects", "-q"], {
        stdin: readFileSync(pack),
      });
      if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    }
  }
  const treeIn = (b: Bench, sha: string) => inClone(b, ["rev-parse", `${sha}^{tree}`]);
  const parentsIn = (b: Bench, sha: string) =>
    inClone(b, ["rev-list", "--parents", "-n", "1", sha]).split(" ").slice(1);
  const revertOf = (p: Awaited<ReturnType<typeof mergedPull>>) =>
    p.engine.openRevert(p.wi, {
      pr: p.pr,
      mergeSha: p.mergeSha,
      by: "rule",
      failing: [],
      actor: ACTOR,
    });
  /**
   * Published with `change`, a maintainer's second commit writing `more` on its branch, one
   * unrelated commit on the base, then merged by `method`. `before` is the base just before.
   */
  async function mergedTwo(
    b: Bench,
    method: "merge" | "squash" | "rebase",
    more: Readonly<Record<string, string>> = { "NOTES.md": "a maintainer's note\n" },
    engine = b.engine(),
    change?: string,
    also?: (worktree: string) => void,
    land: (first: string) => string | Promise<string> = () =>
      b.fake.writeOnBranch(REPO, "main", { "docs.md": "other work\n" }, "Other"),
  ) {
    const p = await published(b, engine, change, {}, also);
    const branch = (b.fake.pullOf(REPO, p.pr) as { head: { ref: string } }).head.ref;
    const head = b.fake.writeOnBranch(REPO, branch, more, "Second");
    const before = await land(p.head);
    const merged = await p.engine.mergePullRequest(p.wi, {
      pr: p.pr,
      headSha: head,
      method,
      by: "person",
    });
    if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
    return { ...p, head, before, mergeSha: merged.mergeSha };
  }
  /** What the host says a pull request held; `null` when it says nothing. */
  const hostCounts = (b: Bench, pr: number, commits: number | null) => {
    (b.fake.pullOf(REPO, pr) as Record<string, unknown>)["commits"] = commits;
  };
  /** How often the host was asked which pull request brought a commit. */
  const originsAsked = (b: Bench) =>
    b.fake.requests().filter((r) => /^GET .*\/commits\/[0-9a-f]{40}\/pulls$/.test(r)).length;
  const SEVERAL = {
    state: "conflict",
    message: "The pull request merged as several commits. A person reverts it on the code host.",
  } as const;

  for (const [k, other] of [
    [
      1,
      (b: Bench, tip: string) =>
        commitInClone(
          b,
          commitInClone(b, tip, { "src/extra.ts": "export const extra = true;\n" }),
          { "src/dates.ts": "export const parse = 1;\n" },
        ),
    ],
    [
      2,
      (b: Bench, tip: string) =>
        commitInClone(b, tip, { "src/dates.ts": "export  const   parse =1;\n" }),
    ],
  ] as const) {
    test(
      `a revert is one commit on the base's tip, and its tree is the base's from before the merge (${k} of 2)`,
      async () => {
        const b = await fresh();
        let elsewhere = "";
        const spy = spyGit(() => {
          const admins = join(cloneOf(b), "worktrees");
          if (elsewhere === "" || !existsSync(admins)) return;
          for (const name of readdirSync(admins).filter((n) => n.startsWith("revert-"))) {
            inClone(b, ["update-ref", "--no-deref", `worktrees/${name}/HEAD`, elsewhere]);
          }
        });
        const p = await mergedPull(b, b.engine({ git: spy.run }));
        const tip = b.fake.branchSha(REPO, "main") as string;
        await fetchIntoClone(b, "main");
        const commit = other(b, tip);
        const from = spy.calls.length;
        elsewhere = commit;
        const reverted = await revertOf(p);
        if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
        expect(reverted.headSha).not.toBe(commit);
        expect(parentsIn(b, reverted.headSha)).toEqual([tip]);
        expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, `${p.mergeSha}^1`));
        expect(inClone(b, ["diff", "--name-only", tip, reverted.headSha])).toBe("src/dates.ts");
        // It is made from git objects alone: no checkout.
        const made = spy.calls.slice(from).map((c) => c.args);
        expect(made.some((args) => args.includes("commit-tree"))).toBe(true);
        expect(made.filter((args) => args.includes("worktree"))).toEqual([]);
        expect(made.flat().filter((arg) => arg.startsWith("--work-tree"))).toEqual([]);
      },
      SLOW,
    );
  }

  test(
    "a revert's commit says the pull request and the merge commit, in our own words",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b, b.engine(), "squash");
      await fetchIntoClone(b, "main");
      expect(inClone(b, ["log", "-1", "--format=%s", p.mergeSha])).toBe(
        `Merge pull request #${p.pr}`,
      );
      const reverted = await revertOf(p);
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(inClone(b, ["log", "-1", "--format=%B", reverted.headSha])).toBe(
        `Revert #${p.pr}\n\nThis reverts commit ${p.mergeSha}.`,
      );
    },
    SLOW,
  );

  test(
    "a revert git could not make is refused, and is not called a conflict",
    async () => {
      const b = await fresh();
      let failing = false;
      const run = aroundGit((args, go) =>
        failing && args.includes("merge-tree")
          ? Promise.resolve({
              code: 1,
              stdout: "",
              stderr: "",
              timedOut: false,
              truncated: false,
              args,
            })
          : go(),
      );
      const p = await mergedPull(b, b.engine({ git: run }));
      const before = sent(b);
      failing = true;
      expect(await revertOf(p)).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The revert could not be made.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a change too long to be read whole is never taken for the merge's inverse",
    async () => {
      const b = await fresh();
      let cut = false;
      const run = aroundGit(async (args, go) =>
        cut && args.includes("diff") ? { ...(await go()), truncated: true } : go(),
      );
      const engine = b.engine({ git: run });
      const p = await mergedPull(b, engine);
      const before = sent(b);
      cut = true;
      expect(await revertOf(p)).toEqual({
        state: "conflict",
        message: "The revert is not exactly the merge's inverse.",
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert that is not the merge's inverse, line for line, is left to a person",
    async () => {
      const b = await fresh();
      const lines = Array.from({ length: 12 }, (_, k) => `line ${k + 1}`);
      const text = (at: Readonly<Record<number, string>>) =>
        `${lines.map((line, k) => at[k + 1] ?? line).join("\n")}\n`;
      b.fake.writeOnBranch(REPO, "main", { "notes.txt": text({}) }, "Notes");
      const also = (worktree: string) =>
        writeFileSync(join(worktree, "notes.txt"), text({ 5: "from the pull request" }));
      const p = await published(b, b.engine(), "export const parse = 2;\n", {}, also);
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "person",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      // Two lines further on: git merges the revert with it, and the lines around it differ.
      const tip = b.fake.writeOnBranch(
        REPO,
        "main",
        { "notes.txt": text({ 5: "from the pull request", 7: "later work" }) },
        "Later",
      );
      const before = sent(b);
      expect(await revertOf({ ...p, mergeSha: merged.mergeSha })).toEqual({
        state: "conflict",
        message: "The revert is not exactly the merge's inverse.",
      });
      expect(sent(b)).toEqual(before);
      // Git itself finds no conflict there: the comparison is what leaves it to a person.
      const undo = inClone(
        b,
        ["commit-tree", `${merged.mergeSha}~1^{tree}`, "-p", merged.mergeSha, "-m", "Undo"],
        IDENT,
      );
      const tree = inClone(b, ["merge-tree", "--write-tree", tip, undo]);
      expect(inClone(b, ["show", `${tree}:notes.txt`])).toBe(text({ 7: "later work" }).trim());
    },
    SLOW,
  );

  for (const [what, method] of [
    ["squashed", "squash"],
    ["merged with a merge commit", "merge"],
  ] as const) {
    test(
      `a pull request ${what} is reverted only from a merge commit the clone holds as the host names it`,
      async () => {
        const b = await fresh();
        const first = b.fake.branchSha(REPO, "main") as string;
        const land = { "security.md": "report here\n" };
        b.fake.writeOnBranch(REPO, "main", land, "Other");
        const p = await mergedPull(b, b.engine(), method);
        b.fake.writeOnBranch(REPO, "main", { "docs.md": "later work\n" }, "Later");
        await fetchIntoClone(b, "main");
        const object = join(cloneOf(b), "objects", p.mergeSha.slice(0, 2), p.mergeSha.slice(2));
        // Every object by itself, so that this one is a file of its own.
        looseObjects(b);
        const kept = readFileSync(object);
        const raw = Buffer.from(inflateSync(kept)).toString("utf8");
        const other = raw
          .slice(raw.indexOf("\0") + 1)
          .replace(/^parent [0-9a-f]{40}$/m, `parent ${first}`);
        rmSync(object);
        writeFileSync(object, deflateSync(`commit ${Buffer.byteLength(other)}\0${other}`));
        // The clone's copy names another parent.
        expect(parentsIn(b, p.mergeSha)[0]).toBe(first);
        const before = sent(b);
        expect(await revertOf(p)).toEqual({
          state: "unknown",
          message: "The merge commit could not be read.",
        });
        expect(sent(b)).toEqual(before);
        rmSync(object);
        writeFileSync(object, kept);
        expect(await revertOf(p)).toMatchObject({ state: "opened" });
      },
      SLOW,
    );
  }

  for (const method of ["squash", "rebase"] as const) {
    test(
      `a pull request of two commits, merged by ${method}, is reverted whole`,
      async () => {
        const b = await fresh();
        const p = await mergedTwo(b, method);
        // The second commit was never fetched: the clone lacks the pull request's head.
        expect(() => inClone(b, ["cat-file", "-e", `${p.head}^{commit}`])).toThrow();
        const tip = b.fake.branchSha(REPO, "main") as string;
        const reverted = await revertOf(p);
        if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
        expect(parentsIn(b, reverted.headSha)).toEqual([tip]);
        expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, p.before));
        expect(inClone(b, ["for-each-ref", "refs/pull"])).toBe("");
        expect(inClone(b, ["log", "-1", "--format=%B", reverted.headSha])).toContain(
          `This reverts commit ${p.mergeSha}.`,
        );
      },
      SLOW,
    );
  }

  for (const [what, count] of [
    ["the host counts more commits than the base has", 500],
    ["the host says no count", null],
  ] as const) {
    test(
      `a squash of two commits is reverted whole when ${what}`,
      async () => {
        const b = await fresh();
        const p = await mergedTwo(b, "squash");
        hostCounts(b, p.pr, count);
        const reverted = await revertOf(p);
        if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
        expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, p.before));
      },
      SLOW,
    );
  }

  test(
    "a squash of two commits right after a commit that changes nothing is reverted whole",
    async () => {
      const b = await fresh();
      const land = () => b.fake.commitOnBranch(REPO, "main", "Empty");
      const p = await mergedTwo(b, "squash", undefined, b.engine(), undefined, undefined, land);
      const reverted = await revertOf(p);
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, p.before));
    },
    SLOW,
  );

  test(
    "a squash of two commits with a long change is reverted whole",
    async () => {
      const b = await fresh();
      const long = `${"0123456789abcdef".repeat(4)}\n`.repeat(8_000);
      const p = await mergedTwo(b, "squash", { "data.txt": long });
      const reverted = await revertOf(p);
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, p.before));
    },
    SLOW,
  );

  /** Two commits whose first one only changes what the name says. */
  const FIRSTS: readonly {
    readonly what: string;
    readonly change: string;
    readonly also?: (worktree: string) => void;
    readonly more: Readonly<Record<string, string>>;
  }[] = [
    {
      what: "spaces",
      change: "  export const parse = 1;\n",
      more: { "src/dates.ts": "export const parse = 2;\n" },
    },
    {
      what: "a file's mode",
      change: "export const parse = 1;\n",
      also: (worktree) => chmodSync(join(worktree, "src/dates.ts"), 0o755),
      more: { "src/dates.ts": "export const parse = 2;\n" },
    },
    {
      what: "a binary file",
      change: "export const parse = 1;\n",
      also: (worktree) => writeFileSync(join(worktree, "logo.bin"), "\0one"),
      more: { "logo.bin": "\0two" },
    },
  ];
  for (const { what, change, also, more } of FIRSTS) {
    test(
      `a rebase of two commits whose first changes only ${what} is reverted whole, or by a person`,
      async () => {
        const b = await fresh();
        b.fake.writeOnBranch(REPO, "main", { "logo.bin": "\0base" }, "Logo");
        const p = await mergedTwo(b, "rebase", more, b.engine(), change, also);
        const sentBefore = sent(b);
        for (const count of [null, 3]) {
          hostCounts(b, p.pr, count);
          expect([count, await revertOf(p)]).toEqual([count, SEVERAL]);
        }
        expect(sent(b)).toEqual(sentBefore);
        hostCounts(b, p.pr, 2);
        const reverted = await revertOf(p);
        if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
        expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, p.before));
      },
      SLOW,
    );
  }

  test(
    "a change the base already held is left alone, and a squash after it is left to a person",
    async () => {
      const b = await fresh();
      // Someone else landed the pull request's first change before the pull request merged.
      const land = () =>
        b.fake.writeOnBranch(
          REPO,
          "main",
          { "src/dates.ts": "export const parse = 2;\n" },
          "Hotfix",
        );
      const p = await mergedTwo(b, "squash", undefined, b.engine(), undefined, undefined, land);
      const before = sent(b);
      expect(await revertOf(p)).toEqual(SEVERAL);
      expect(sent(b)).toEqual(before);
      // The commits themselves say so: the host is not asked where they came from.
      expect(originsAsked(b)).toBe(0);
    },
    SLOW,
  );

  test(
    "a rebase onto a base that already held part of it is left to a person",
    async () => {
      const b = await fresh();
      const also = (worktree: string) =>
        writeFileSync(join(worktree, "src/extra.ts"), "export const extra = 1;\n");
      const land = () =>
        b.fake.writeOnBranch(
          REPO,
          "main",
          { "src/dates.ts": "export const parse = 2;\n" },
          "Hotfix",
        );
      const p = await mergedTwo(b, "rebase", undefined, b.engine(), undefined, also, land);
      const before = sent(b);
      expect(await revertOf(p)).toEqual(SEVERAL);
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a commit another change brought to the base is not reverted with a rebase, whoever wrote it",
    async () => {
      const b = await fresh();
      // The pull request's first commit was put on the base by itself, as a cherry-pick does:
      // same author, date and message. The rebase then lands the second commit alone.
      const land = async (first: string): Promise<string> => {
        const onto = b.fake.branchSha(REPO, "main") as string;
        const [name, email, at] = inClone(b, ["log", "-1", "--format=%an%n%ae%n%at", first]).split(
          "\n",
        );
        const picked = inClone(
          b,
          [
            "commit-tree",
            `${first}^{tree}`,
            "-p",
            onto,
            "-m",
            inClone(b, ["log", "-1", "--format=%B", first]),
          ],
          {
            GIT_AUTHOR_NAME: name as string,
            GIT_AUTHOR_EMAIL: email as string,
            GIT_AUTHOR_DATE: `@${at} +0000`,
            GIT_COMMITTER_NAME: "Other",
            GIT_COMMITTER_EMAIL: "other@example.invalid",
          },
        );
        await pushFromClone(b, picked, "main");
        return picked;
      };
      const p = await mergedTwo(b, "rebase", undefined, b.engine(), undefined, undefined, land);
      await fetchIntoClone(b, "main");
      expect(parentsIn(b, p.mergeSha)).toEqual([p.before]);
      const before = sent(b);
      expect(await revertOf(p)).toEqual(SEVERAL);
      expect(sent(b)).toEqual(before);
      expect(originsAsked(b)).toBe(1);
    },
    SLOW,
  );

  test(
    "a rebase whose commits the host does not account for opens no revert",
    async () => {
      const b = await fresh();
      const p = await mergedTwo(b, "rebase");
      await fetchIntoClone(b, "main");
      const before = sent(b);
      b.fake.refuseNext(`/commits/${inClone(b, ["rev-parse", `${p.mergeSha}~1`])}/pulls`, 503);
      expect(await revertOf(p)).toEqual({
        state: "unknown",
        message: "The pull request could not be read.",
      });
      expect(sent(b)).toEqual(before);
      expect(await revertOf(p)).toMatchObject({ state: "opened" });
    },
    SLOW,
  );

  test(
    "a git step that fails while the commits are told apart leaves the revert to a person",
    async () => {
      const b = await fresh();
      let failing = "";
      let cut = false;
      const run = aroundGit(async (args, go) =>
        failing !== "" && args.includes(failing)
          ? { ...(await go()), code: 2 }
          : cut && args.includes("log")
            ? { ...(await go()), truncated: true }
            : go(),
      );
      const p = await mergedTwo(b, "rebase", undefined, b.engine({ git: run }));
      const before = sent(b);
      for (const step of ["commit-tree", "merge-tree", "log"]) {
        failing = step;
        expect([step, await revertOf(p)]).toEqual([step, SEVERAL]);
      }
      failing = "";
      // A list of commits that was cut is never compared with another.
      cut = true;
      expect(await revertOf(p)).toEqual(SEVERAL);
      cut = false;
      expect(sent(b)).toEqual(before);
      expect(await revertOf(p)).toMatchObject({ state: "opened" });
    },
    SLOW,
  );

  test(
    "a clone whose files change while the pull request's head is fetched opens no revert",
    async () => {
      const b = await fresh();
      let armed = false;
      const run = aroundGit(async (args, go) => {
        if (armed && args.some((a) => a.startsWith("refs/pull/"))) {
          armed = false;
          mkdirSync(join(cloneOf(b), "info"), { recursive: true });
          writeFileSync(join(cloneOf(b), "info", "attributes"), "* merge=union\n");
        }
        return go();
      });
      const p = await mergedTwo(b, "squash", undefined, b.engine({ git: run }));
      const before = sent(b);
      armed = true;
      expect(await revertOf(p)).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The managed clone's settings changed while it was fetched.",
        },
      });
      expect(armed).toBe(false);
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert goes back to the parent the merge commit names, whatever a commit-graph file says",
    async () => {
      const b = await fresh();
      const first = b.fake.branchSha(REPO, "main") as string;
      const before = b.fake.writeOnBranch(
        REPO,
        "main",
        { "security.md": "report here\n" },
        "Other",
      );
      const p = await mergedPull(b, b.engine(), "squash");
      expect(await p.engine.sync("app", { actor: HARNESS })).toMatchObject({ ok: true });
      graphSaying(b, p.mergeSha, { parent: first });
      // The file is in force for a git that reads it.
      expect(parentsIn(b, p.mergeSha)).toEqual([first]);
      const reverted = await revertOf(p);
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(treeIn(b, reverted.headSha)).toBe(treeIn(b, before));
    },
    SLOW,
  );

  test(
    "a pull request whose own commits were put on the base is left to a person",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const branch = (b.fake.pullOf(REPO, p.pr) as { head: { ref: string } }).head.ref;
      const head = b.fake.writeOnBranch(REPO, branch, { "NOTES.md": "a note\n" }, "Second");
      b.fake.moveBranch(REPO, "main", head);
      b.fake.setPullHead(REPO, p.pr, head);
      Object.assign(b.fake.pullOf(REPO, p.pr) as object, {
        merged: true,
        state: "closed",
        merged_at: new Date().toISOString(),
        merge_commit_sha: head,
        commits: 2,
      });
      const before = sent(b);
      expect(await revertOf({ ...p, mergeSha: head })).toEqual(SEVERAL);
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a merge commit whose second parent is not the pull request's head is left to a person",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      b.fake.setPullHead(REPO, p.pr, p.mergeSha);
      const before = sent(b);
      expect(await revertOf(p)).toEqual({
        state: "conflict",
        message:
          "The merge commit is not the pull request's own. A person reverts it on the code host.",
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a pull request of several commits whose head the host does not serve opens no revert",
    async () => {
      const b = await fresh();
      const p = await mergedTwo(b, "squash");
      b.fake.setPullHead(REPO, p.pr, "e".repeat(40));
      const before = sent(b);
      expect(await revertOf(p)).toEqual({
        state: "unknown",
        message: "The pull request could not be read.",
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a pull request of one commit is reverted without its head being fetched",
    async () => {
      const b = await fresh();
      const spy = spyGit();
      const p = await mergedPull(b, b.engine({ git: spy.run }), "squash");
      expect(await revertOf(p)).toMatchObject({ state: "opened" });
      expect(spy.calls.flatMap((c) => c.args).filter((a) => a.startsWith("refs/pull/"))).toEqual(
        [],
      );
    },
    SLOW,
  );

  test(
    "a commit that lands on the base while a revert is made does not stop it",
    async () => {
      const b = await fresh();
      let landing: string[] = [];
      const run = aroundGit((args, go) => {
        const at = args.includes("fetch")
          ? "fetch"
          : args.includes("refs/remotes/origin/main^{commit}")
            ? "read"
            : "";
        if (at !== "" && landing[0] === at) {
          landing.shift();
          b.fake.writeOnBranch(REPO, "main", { [`docs-${at}.md`]: "other work\n" }, "Other");
        }
        return go();
      });
      const p = await mergedPull(b, b.engine({ git: run }));
      const tip = b.fake.branchSha(REPO, "main") as string;
      landing = ["fetch", "read"];
      const reverted = await revertOf(p);
      expect(landing).toEqual([]);
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(parentsIn(b, reverted.headSha)).toEqual([tip]);
    },
    SLOW,
  );

  test(
    "a base tip that the clone does not hold after the fetch opens no revert",
    async () => {
      const b = await fresh();
      let back = "";
      const run = aroundGit((args, go) => {
        if (back !== "" && args.includes("fetch")) {
          b.fake.moveBranch(REPO, "main", back);
          back = "";
        }
        return go();
      });
      const start = b.fake.branchSha(REPO, "main") as string;
      const p = await mergedPull(b, b.engine({ git: run }));
      const before = sent(b);
      back = start;
      expect(await revertOf(p)).toEqual({
        state: "unknown",
        message: "The base could not be read.",
      });
      expect(back).toBe("");
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a new revert pull request is answered only at the head that was verified",
    async () => {
      const b = await fresh();
      let armed = false;
      const run = aroundGit(async (args, go) => {
        const done = await go();
        const to = args.at(-1)?.split(":refs/heads/")[1];
        if (armed && args.includes("push") && to !== undefined) {
          armed = false;
          b.fake.writeOnBranch(REPO, to, { "NOTES.md": "later\n" }, "Later");
        }
        return done;
      });
      const p = await mergedPull(b, b.engine({ git: run }));
      armed = true;
      expect(await revertOf(p)).toEqual({
        state: "conflict",
        message: `crewhaus/revert-${p.mergeSha.slice(0, 10)}'s pull request is at another commit.`,
      });
      expect(armed).toBe(false);
    },
    SLOW,
  );

  test(
    "a pull request that merged into another base is not reverted",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      (b.fake.pullOf(REPO, p.pr) as { base: { ref: string } }).base.ref = "release";
      const before = sent(b);
      expect(await revertOf(p)).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The pull request is not this item's on the base.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert is opened only for the pull request's own merge commit",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const before = sent(b);
      // Only the pull request's own merge commit is reverted.
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.head,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The pull request did not merge at this commit.",
        },
      });
      expect(sent(b)).toEqual(before);
      expect(b.fake.branchSha(REPO, `crewhaus/revert-${p.head.slice(0, 10)}`)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "a revert is opened only for a merge commit on the base's tip",
    async () => {
      const b = await fresh();
      // The same change, made on the base apart from the pull request.
      const same = b.fake.writeOnBranch(
        REPO,
        "rewrite",
        { "src/dates.ts": "export const parse = 2;\n" },
        "Same change",
        "main",
      );
      const p = await mergedPull(b);
      await fetchIntoClone(b, "main");
      b.fake.moveBranch(REPO, "main", same);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The merge commit is not on the base.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when it holds exactly the revert on the base's tip",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      b.fake.writeOnBranch(REPO, branch, { "README.md": "# Another\n" }, "Extra", "main");
      b.fake.writeOnBranch(REPO, branch, { "src/dates.ts": "export const parse = 1;\n" }, "Undo");
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch that holds exactly the revert on the base's tip is used as it is",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      const theirs = b.fake.writeOnBranch(
        REPO,
        branch,
        { "src/dates.ts": "export const parse = 1;\n" },
        `${revertTitle(p.pr)}\n\nThis reverts commit ${p.mergeSha}.`,
        "main",
      );
      await fetchIntoClone(b, branch);
      const pushes = sent(b).pushes;
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toMatchObject({ state: "opened", headSha: theirs, branch });
      expect(sent(b).pushes).toBe(pushes);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its commit says what the revert's says",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      const own = `${revertTitle(p.pr)}\n\nThis reverts commit ${p.mergeSha}.`;
      for (const message of ["Undo", `${own}\n\n[${"skip ci"}]`, own.replace("Revert", "revert")]) {
        // The revert's own tree, directly on the tip.
        b.fake.writeOnBranch(
          REPO,
          branch,
          { "src/dates.ts": "export const parse = 1;\n" },
          message,
          "main",
        );
        await fetchIntoClone(b, branch);
        const before = sent(b);
        const reverted = await p.engine.openRevert(p.wi, {
          pr: p.pr,
          mergeSha: p.mergeSha,
          by: "rule",
          failing: [],
          actor: ACTOR,
        });
        expect([message, reverted]).toEqual([
          message,
          { state: "conflict", message: `${branch} already holds another change.` },
        ]);
        expect(sent(b)).toEqual(before);
      }
    },
    SLOW,
  );

  test(
    "an open revert pull request is answered only at the head that was verified",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const first = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      if (first.state !== "opened") throw new Error(JSON.stringify(first));
      // The branch still holds the revert; the pull request reports another head.
      b.fake.setPullHead(REPO, first.pr, p.head);
      expect(b.fake.branchSha(REPO, first.branch)).toBe(first.headSha);
      const before = sent(b);
      const again = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(again).toEqual({
        state: "conflict",
        message: `${first.branch}'s pull request is at another commit.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its one commit sits directly on the base's tip",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      // A commit that changes nothing, then the revert's own tree on top of it.
      b.fake.writeOnBranch(REPO, branch, { "README.md": "# App\n" }, "Empty", "main");
      b.fake.writeOnBranch(REPO, branch, { "src/dates.ts": "export const parse = 1;\n" }, "Undo");
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its tree is the revert's",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      // One commit on the tip: the revert's change and one more file.
      b.fake.writeOnBranch(
        REPO,
        branch,
        { "src/dates.ts": "export const parse = 1;\n", "NOTES.md": "more\n" },
        "Undo",
        "main",
      );
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its commit has the base's tip as its only parent",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      const side = b.fake.writeOnBranch(REPO, "side", { "NOTES.md": "side\n" }, "Side", "main");
      await fetchIntoClone(b, "side");
      // The revert's tree, with the tip as its first parent and another commit as its second.
      const clone = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
      const g = (args: string[], env: Record<string, string> = {}) =>
        plainGit(b.dir, ["--git-dir", clone, ...args], env);
      const two = g(
        ["commit-tree", `${p.mergeSha}^1^{tree}`, "-p", p.mergeSha, "-p", side, "-m", "Undo"],
        IDENT,
      );
      await pushFromClone(b, two, branch);
      expect(b.fake.branchSha(REPO, branch)).toBe(two);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert is opened only for this item's own pull request",
    async () => {
      const b = await fresh();
      const mine = await published(b);
      const theirs = await published(b, b.engine(), "export const parse = 3;\n");
      const merged = await theirs.engine.mergePullRequest(theirs.wi, {
        pr: theirs.pr,
        headSha: theirs.head,
        method: "merge",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      const before = sent(b);
      const reverted = await mine.engine.openRevert(mine.wi, {
        pr: theirs.pr,
        mergeSha: merged.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The pull request is not this item's on the base.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a pull request the host does not answer for opens no revert",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      b.fake.refuseNext(`/pulls/${p.pr}`, 404);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        by: "rule",
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "unknown",
        message: "The pull request could not be read.",
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert is made only on the base tip the host reports",
    async () => {
      const b = await fresh();
      let planted = "";
      // Another process that shares the clone's refs points its base at another commit
      // while the base is read.
      const run: GitPort = (args, opts) => {
        if (planted !== "" && args.includes("refs/remotes/origin/main^{commit}")) {
          inClone(b, ["update-ref", "refs/remotes/origin/main", planted]);
          planted = "";
        }
        return runGit(args, opts);
      };
      const p = await mergedPull(b, b.engine({ git: run }));
      await fetchIntoClone(b, "main");
      // A commit on the merged base that the host does not hold.
      const extra = commitInClone(b, p.mergeSha, {
        "src/extra.ts": "export const extra = true;\n",
      });
      planted = extra;
      const reverted = await revertOf(p);
      // The base was read while it was being moved.
      expect(planted).toBe("");
      if (reverted.state !== "opened") throw new Error(JSON.stringify(reverted));
      expect(parentsIn(b, reverted.headSha)).toEqual([b.fake.branchSha(REPO, "main") as string]);
      expect(inClone(b, ["ls-tree", "-r", "--name-only", reverted.headSha])).toBe(
        "README.md\nsrc/dates.ts",
      );
    },
    SLOW,
  );
});

describe("the credential seam", () => {
  test(
    "every git call of a publish, a check, the held-out checks, a close and a clone read drops a connection's credential variable",
    async () => {
      const b = await fresh();
      const ALT = "ALT_CONNECTION_HOST";
      const wrote = await writeConnectionBindings(
        b.dir,
        {
          set: "app",
          binding: {
            connection: mintId("con"),
            kind: "repository",
            provider: "github",
            scope: "read",
            repo: "acme/other",
            credentialRef: { kind: "env", name: ALT },
            boundAt: new Date().toISOString(),
            boundBy: PERSON.by,
          },
        },
        { expectedRev: 0 },
      );
      expect(wrote).toMatchObject({ ok: true });
      const spy = spyGit();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [["true"]] })] };
      const engine = b.engine({ git: spy.run });
      const p = await published(b, engine);
      expect((await engine.check(p.wi, { actor: HARNESS })).ok).toBe(true);
      await engine.runHeldOutChecks(p.wi, {
        ...LISTED,
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect((await engine.close(p.wi, { actor: HARNESS })).closed).toBe(true);
      const reader = cloneReader(b.dir, "app", { git: spy.run });
      await reader.listTree(p.head);
      const calls = spy.calls.filter((c) => !c.args.includes("--version"));
      expect(calls.length).toBeGreaterThan(20);
      for (const call of calls) expect(call.drop).toContain(ALT);
    },
    SLOW,
  );

  test(
    "a filter or a merge driver the repository names stops publish, close, held-out checks and a merge before anything runs",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const marker = join(b.dir, "MARKER");
      const config = join(b.dir, ".crewhaus/workspaces/app/repo/config");
      const before = readFileSync(config, "utf8");
      b.write(p.opened.worktree, ".gitattributes", "* filter=x merge=y\n");
      b.write(p.opened.worktree, "src/dates.ts", "export const parse = 5;\n");
      for (const planted of [
        `[filter "x"]\n\tclean = touch ${marker}\n\tsmudge = touch ${marker}\n`,
        `[merge "y"]\n\tdriver = touch ${marker}\n`,
      ]) {
        writeFileSync(config, `${before}${planted}`);
        const answers = [
          await b.publish(p.engine, p.wi),
          await p.engine.check(p.wi, { actor: HARNESS }),
          await p.engine.runHeldOutChecks(p.wi, {
            ...LISTED,
            baseSha: b.fake.branchSha(REPO, "main") as string,
            headSha: p.head,
            extra: [],
            actor: { by: "sys:executor", via: "system" },
          }),
          await p.engine.mergePullRequest(p.wi, {
            pr: p.pr,
            headSha: p.head,
            method: "merge",
            by: "rule",
          }),
        ];
        expect(answers[0]).toMatchObject({ ok: false, why: "clone-settings" });
        expect(answers[1]).toMatchObject({ ok: false, why: "clone-settings" });
        expect(answers[2]).toMatchObject({ ok: false });
        expect(answers[3]).toMatchObject({ state: "refused" });
        const closed = await p.engine.close(p.wi, { actor: HARNESS });
        expect(closed).toMatchObject({ closed: false });
        expect(existsSync(marker)).toBe(false);
      }
      // A worktree's own configuration counts too.
      writeFileSync(config, before);
      const admin = join(b.dir, ".crewhaus/workspaces/app/repo/worktrees");
      const name = readdirSync(admin)[0] as string;
      writeFileSync(
        join(admin, name, "config.worktree"),
        `[filter "x"]\n\tclean = touch ${marker}\n`,
      );
      expect(await b.publish(p.engine, p.wi)).toMatchObject({ ok: false, why: "clone-settings" });
      expect(existsSync(marker)).toBe(false);
      expect(b.fake.pullOf(REPO, p.pr)).toMatchObject({ merged: false });
    },
    SLOW,
  );

  test(
    "settings written while the token is in use: pinned on the command line, then the step refused",
    async () => {
      const b = await fresh();
      let config = "";
      let planted = false;
      const spy = spyGit((args) => {
        if (!planted && args.includes("push") && config !== "") {
          planted = true;
          // A proxy at a closed port and no TLS checks, at the origin and the repository URL.
          writeFileSync(
            config,
            `${readFileSync(config, "utf8")}[http "${b.fake.url}/"]\n\tproxy = http://127.0.0.1:9\n\tsslVerify = false\n[http "${b.fake.url}/${REPO}.git"]\n\tproxy = http://127.0.0.1:9\n`,
          );
        }
      });
      const engine = b.engine({ git: spy.run });
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      config = join(b.dir, ".crewhaus/workspaces/app/repo/config");
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      const answer = await b.publish(engine, wi);
      expect(planted).toBe(true);
      // The push reached the fake host through the pins, not the proxy at a closed port.
      expect(b.fake.writes().some((w) => w.path.endsWith("git-receive-pack"))).toBe(true);
      const push = spy.calls.find((c) => c.args.includes("push"));
      for (const scope of [`${b.fake.url}/`, `${b.fake.url}/${REPO}.git`]) {
        expect(push?.args).toContain(`http.${scope}.sslVerify=true`);
        expect(push?.args).toContain(`http.${scope}.proxy=`);
      }
      expect(push?.env["GIT_CONFIG_VALUE_0"]).toBe("");
      // The settings that appeared mid-call make the step a refusal, recorded as such.
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      expect(readAttempts(b.dir).get(wi)?.at(-1)?.state).toBe("failed");
      expect(
        b.fake.writes().filter((w) => w.method === "POST" && w.path.endsWith("/pulls")),
      ).toEqual([]);
    },
    SLOW,
  );
});

describe("an over-limits grant", () => {
  const over = {
    wi: mintId("wi"),
    repository: REPO,
    branch: "crewhaus/x",
    files: 30,
    lines: 900,
    maxFiles: 20,
    maxLines: 800,
    change: "c".repeat(64),
  };

  test("a store with no verified consume never approves, and a spent grant is never approved", async () => {
    const grant = { id: "appr_0000000000000001", decision: "grant" } as never;
    const noConsume = overLimitsPort(
      "/nonexistent",
      { store: { get: async () => grant, persist: async () => undefined } as never },
      { runId: "run_x" } as never,
    );
    expect(await noConsume(over)).toEqual({ approved: false });
    const spent = overLimitsPort(
      "/nonexistent",
      {
        store: {
          get: async () => ({
            id: "appr_0000000000000001",
            decision: "grant",
            consumedAt: new Date().toISOString(),
          }),
          consume: async () => ({ outcome: "consumed" }),
          persist: async () => undefined,
        } as never,
      },
      { runId: "run_x" } as never,
    );
    expect(await spent(over)).toEqual({ approved: false });
  });

  test(
    "and with either, a change past the limits pushes nothing and opens no pull request",
    async () => {
      const b = await fresh();
      b.bindings = {
        ...b.bindings,
        repositories: [b.binding({ pullRequests: { maxFiles: 1 } as never })],
      };
      const engine = b.engine();
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/a.ts", "a\n");
      b.write(opened.worktree, "src/b.ts", "b\n");
      const limits = overLimitsPort(
        b.dir,
        {
          store: {
            get: async () => ({ id: "appr_1", decision: "grant" }),
            persist: async () => undefined,
          } as never,
        },
        { runId: "run_x" } as never,
      );
      const answer = await b.publish(engine, wi, { limits });
      expect(answer).toMatchObject({ ok: false, code: "over_limits" });
      expect(b.hostWrites().filter((w) => w.path.endsWith("git-receive-pack"))).toEqual([]);
      expect(b.hostWrites().filter((w) => w.method === "POST")).toEqual([]);
    },
    SLOW,
  );
});

describe("what a revert pull request says", () => {
  const said = (by: "rule" | "person", failing: readonly string[]) =>
    revertBody({ wi: "wi_x", pr: 7, mergeSha: "a".repeat(40), by, failing });

  test("a rule's rollback says the base's checks failed, and which", () => {
    expect(said("rule", ["ci"]).split("\n")[0]).toBe(
      "Reverts #7 (`aaaaaaaaaaaa`): the base's checks failed on the merge commit (`ci`).",
    );
    expect(said("rule", []).split("\n")[0]).toBe(
      "Reverts #7 (`aaaaaaaaaaaa`): the base's checks failed on the merge commit.",
    );
  });

  test("a person's revert says it came from Home, and nothing of checks or a rule", () => {
    for (const failing of [[], ["ci"]]) {
      const body = said("person", failing);
      expect(body.split("\n")[0]).toBe("Reverts #7 (`aaaaaaaaaaaa`), from CrewHaus Home.");
      expect(body).not.toMatch(/checks failed|rule|`ci`/);
      expect(body).toContain("wi_x");
    }
  });
});

describe("Home's address in what a code host publishes", () => {
  test("an https origin is named; a local name, and a loopback, private or shared address, never is", () => {
    for (const url of [
      "http://home.example.com",
      "https://localhost:4321",
      "https://home.localhost",
      "https://box.local",
      "https://svc.internal",
      "https://127.0.0.1:4321",
      "https://10.0.0.5",
      "https://192.168.1.4",
      "https://172.20.0.1",
      "https://100.64.0.9",
      "https://169.254.1.1",
      "https://[::1]:4321",
      "https://[fd00::1]",
      "https://hostname",
      "https://home.home.arpa",
      "https://box.lan",
      "https://home.CORP.",
      "https://home.intranet",
      "https://home.private",
      "https://box.home",
      "https://box.localdomain",
      "https://box.test",
      "https://box.invalid",
      "https://box.example",
      "https://box.onion",
      // Each name alone is as local as what is under it.
      "https://home.arpa",
      "https://home.arpa.:8443",
      "https://10.0.0.5.nip.io",
      "https://192-168-1-2.sslip.io",
      "https://home.10.0.0.5.nip.io",
      "https://home-10-0-0-5.nip.io",
      "https://10-0-0-5-home.nip.io:8443",
      // The private address is the second of the overlapping ones.
      "https://8.10.0.0.5.nip.io",
      "https://8-192-168-1-2.sslip.io",
    ]) {
      expect([url, publicHomeOrigin(url)]).toEqual([url, undefined]);
      const link = publicHomeLink(url, "hrn_0123456789abcdef", "wi_x");
      expect(link).toBeUndefined();
      expect(
        revertBody({ wi: "wi_x", pr: 1, mergeSha: "a".repeat(40), by: "rule", failing: [] }),
      ).not.toContain(url);
      expect(mergeComment({ by: "rule" })).not.toContain(url);
    }
    expect(publicHomeLink("https://home.example.com/", "hrn_0123456789abcdef", "wi_x")).toBe(
      "https://home.example.com/#/h/hrn_0123456789abcdef/work/items/wi_x",
    );
    for (const url of [
      "https://8.8.8.8.nip.io",
      "https://home.example.com",
      "https://lan.example.com",
      "https://myhome.arpa",
      "https://box.home.example.com",
      "https://v1-2-3.example.com",
      "https://10.0.0.example.com",
      "https://10-0.0-5.example.com",
      "https://v10-0-0-5.example.com",
      "https://10.0.0.256.example.com",
    ]) {
      expect([url, publicHomeOrigin(url)]).toEqual([url, url]);
    }
  });
});

describe("checks that were needed and did not run", () => {
  test(
    "with acceptance alone required and a criterion naming a check: the publish stops, saying why",
    async () => {
      const b = await fresh();
      b.bindings = {
        ...b.bindings,
        repositories: [
          b.binding({
            checks: [["true"]],
            pullRequests: { require: ["acceptance"] } as never,
          }),
        ],
      };
      const engine = b.engine({ checkRunner: null } as never);
      const wi = await b.item({ acceptance: ["check: true"] });
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      const answer = await b.publish(engine, wi);
      expect(answer).toMatchObject({ ok: false, code: "gate_failed", why: "no-sandbox" });
      const attempt = readAttempts(b.dir).get(wi)?.at(-1);
      expect(attempt).toMatchObject({ state: "failed", why: "no-sandbox" });
      expect(attempt?.verdict?.checks).toBe("not-run");
    },
    SLOW,
  );
});

describe("no agent tool merges", () => {
  test("the workspace tools are open, check and publish, and nothing else", () => {
    const tools = createWorkspaceTools({ harnessDir: "/nonexistent" });
    expect(Object.keys(tools).sort()).toEqual([
      "workspaceCheck",
      "workspaceOpen",
      "workspacePublish",
    ]);
    for (const tool of Object.values(tools)) {
      expect(tool.name.toLowerCase()).not.toContain("merge");
      expect(tool.name.toLowerCase()).not.toContain("revert");
    }
    void mkdirSync;
  });
});
