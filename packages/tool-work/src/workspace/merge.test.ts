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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { writeConnectionBindings } from "@crewhaus/control-records";
import { runGit } from "@crewhaus/tool-git/run";
import { checkSetDigest, heldOutKey, readAttempts, readWorkspaces } from "../work-items/index";
import { createWorkspaceTools } from "../workspace-tools";
import { type GitPort, git } from "./git";
import { publicHomeLink, publicHomeOrigin } from "./home-link";
import { overLimitsPort } from "./limits";
import { mergeComment, revertBody } from "./pr-body";
import { cloneReader, rewritesHistory } from "./reader";
import { type Bench, HARNESS, PERSON, REPO, bench, hostRunner, plainGit } from "./test-helpers";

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

/** An item published as a pull request; answers its id, the PR and the head it opened at. */
async function published(b: Bench, engine = b.engine(), change = "export const parse = 2;\n") {
  const wi = await b.item();
  const opened = await engine.open(wi, { actor: HARNESS });
  if (!opened.ok) throw new Error(opened.message);
  b.write(opened.worktree, "src/dates.ts", change);
  const answer = await b.publish(engine, wi);
  if (!answer.ok || answer.state !== "done") throw new Error(JSON.stringify(answer));
  const pull = b.fake.pullOf(REPO, answer.pr as number) as { head: { sha: string } };
  return { wi, engine, opened, pr: answer.pr as number, head: pull.head.sha };
}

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
    "replace refs and grafts change nothing a held-out check runs on: every git call turns them off, and a clone holding either is refused",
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
      writeFileSync(packed, before);
      mkdirSync(join(repo, "info"), { recursive: true });
      writeFileSync(join(repo, "info", "grafts"), `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      rmSync(join(repo, "info", "grafts"));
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
      expect(calls[0]?.env).toMatchObject({
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_GRAFT_FILE: "/dev/null",
      });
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

describe("Home's address in what a code host publishes", () => {
  test("only a public https origin is named; a loopback, private or shared address never is", () => {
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
    ]) {
      expect([url, publicHomeOrigin(url)]).toEqual([url, undefined]);
      const link = publicHomeLink(url, "hrn_0123456789abcdef", "wi_x");
      expect(link).toBeUndefined();
      expect(
        revertBody({ wi: "wi_x", pr: 1, mergeSha: "a".repeat(40), failing: [] }),
      ).not.toContain(url);
      expect(mergeComment({ by: "rule" })).not.toContain(url);
    }
    expect(publicHomeLink("https://home.example.com/", "hrn_0123456789abcdef", "wi_x")).toBe(
      "https://home.example.com/#/h/hrn_0123456789abcdef/work/items/wi_x",
    );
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
