import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MACHINES, mintId } from "@crewhaus/control-contract";
import { casAppend, deploymentsLedger, segmentRel } from "@crewhaus/control-records";
import { specRevision } from "@crewhaus/ir/policy";
import { skipsChecks } from "@crewhaus/tool-codehost/pulls";
import type { WorkRevision } from "../work-items/index";
import { type AcceptanceInput, JUDGE_DIFF_MAX, acceptanceCheck, changeText } from "./acceptance";
import {
  NOT_ACTIVE_BINDINGS,
  NO_BINDINGS,
  type RepositoryBinding,
  WorkspaceConfigError,
  _resetWorkspaceBindings,
  acceptanceIntent,
  activeBindings,
  activeBindingsIfReadable,
  activeBindingsOrProblem,
  activeBuildBindings,
  assertHarnessCwd,
  bindWorkspaceRepositories,
  bindingDirOf,
  bindingsFileOf,
  noActiveBindings,
  parseWorkspaceConfig,
  processBindings,
  readActiveBindings,
  readBindings,
  writeBindings,
} from "./bindings";
import { type CheckResult, checkImageFor, runDeclaredChecks, sandboxCheckRunner } from "./checks";
import { credentialValues, scanSecrets, secretIn } from "./egress";
import {
  exactPatch,
  gitIsRecent,
  parseAddedLines,
  parseNumstat,
  strangeCloneConfig,
  strangeConfigKeys,
} from "./git";
import { mergeCommitText, pullBody, pullTitle } from "./pr-body";
import { appendAttempt, takePublishHold, worktreeNameOf, writeCheckFile } from "./records";
import { PLANTED, judgeThat, plantedClassifier } from "./test-helpers";

const dirs: string[] = [];
const cwd = process.cwd();
afterEach(() => {
  process.chdir(cwd);
  _resetWorkspaceBindings();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-work-units-")));
  dirs.push(dir);
  return dir;
}

const BINDING: RepositoryBinding = {
  name: "app",
  host: "github",
  repo: "acme/app",
  base: "main",
  branchPrefix: "crewhaus/",
  checks: [["bun", "test"]],
  checkTimeoutMs: 1000,
  pullRequests: {
    draft: true,
    maxFiles: 20,
    maxLines: 800,
    revalidate: "rebase",
    require: ["checks", "acceptance"],
  },
  server: { api: "https://api.github.com", git: "https://github.com" },
};

describe("bindings", () => {
  const raw = { repositories: [BINDING], tokenEnv: "GITHUB_TOKEN" };

  test("the registrar creates each binding's directory and writes the one file Home reads", () => {
    const dir = harness();
    process.chdir(dir);
    bindWorkspaceRepositories({
      ...raw,
      intent: { purpose: "a planted purpose" },
      judge: { model: "judge-model" },
    });
    expect(statSync(join(dir, bindingDirOf("app"))).mode & 0o777).toBe(0o700);
    const file = join(dir, ".crewhaus/run/control/work/bindings.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("planted purpose");
    expect(text).not.toContain("judge-model");
    expect(readBindings(dir)).toEqual({ v: 1, repositories: [BINDING], tokenEnv: "GITHUB_TOKEN" });
    expect(activeBindings()).toEqual({ v: 1, repositories: [BINDING], tokenEnv: "GITHUB_TOKEN" });
    expect(acceptanceIntent()).toEqual({ purpose: "a planted purpose" });
    // Nothing else is written at boot.
    expect(existsSync(join(dir, bindingDirOf("app"), "repo"))).toBe(false);
  });

  test("no block registers nothing, and the tools say what to declare", () => {
    bindWorkspaceRepositories(undefined);
    const none = activeBindings();
    expect("problem" in none && none.problem).toContain("repositories");
  });

  test("an intent that looks like a variable is that text, never its value", () => {
    const dir = harness();
    process.chdir(dir);
    bindWorkspaceRepositories({ ...raw, intent: { purpose: "$HOME" } });
    expect(acceptanceIntent()?.purpose).toBe("$HOME");
  });

  test("a directory that cannot be written leaves the tools refusing with the reason", () => {
    const dir = harness();
    writeFileSync(join(dir, ".crewhaus"), "not a directory");
    process.chdir(dir);
    bindWorkspaceRepositories(raw);
    const none = activeBindings();
    expect("problem" in none).toBe(true);
  });

  test("a block it cannot take is refused, naming the binding", () => {
    for (const bad of [
      { name: "App" },
      { host: "gitlab" },
      { repo: "acme" },
      { base: "-x" },
      { branchPrefix: "crewhaus" },
      { checks: ["bun test"] },
      { server: {} },
      { pullRequests: { ...BINDING.pullRequests, require: [] } },
    ]) {
      expect(() => parseWorkspaceConfig({ repositories: [{ ...BINDING, ...bad }] })).toThrow(
        WorkspaceConfigError,
      );
    }
    expect(() => parseWorkspaceConfig({ repositories: [BINDING, BINDING] })).toThrow(/once/);
  });

  test("a harness never works from inside a workspace", () => {
    const dir = harness();
    writeBindings(dir, { v: 1, repositories: [BINDING] });
    expect(() => assertHarnessCwd(dir)).not.toThrow();
    process.chdir(join(dir, bindingDirOf("app")));
    expect(() => assertHarnessCwd(dir)).toThrow(/never inside a workspace/);
    expect(() => bindWorkspaceRepositories(raw)).toThrow(/never inside a workspace/);
    process.chdir(cwd);
    expect(() => assertHarnessCwd(join(dir, bindingDirOf("app")))).toThrow(/never inside/);
  });
});

describe("whose build the bindings are", () => {
  const ACTIVE = specRevision("name: active\n");
  const OTHER = specRevision("name: other\n");
  const FILE = { v: 1, repositories: [BINDING] } as const;

  /** Activate a build whose record names this spec revision, or none. */
  async function activate(dir: string, specHash?: string): Promise<void> {
    const row = {
      id: mintId("dep"),
      artifact: {
        digest: "d".repeat(64),
        shape: "cli",
        entry: "dist/agent.ts",
        ...(specHash !== undefined ? { specHash } : {}),
      },
    };
    const ledger = deploymentsLedger(dir);
    await casAppend(ledger, row.id, null, { ...row, state: "prepared" });
    const activatedAt = new Date().toISOString();
    await casAppend(ledger, row.id, "prepared", { ...row, state: "active", activatedAt });
  }

  /** The deployment ledger as a file no reader takes. */
  function breakLedger(dir: string): void {
    const file = join(dir, segmentRel(deploymentsLedger(dir).records, 1));
    rmSync(file, { force: true });
    mkdirSync(file, { recursive: true });
  }

  test("the stamp is written and read back; one that is no revision is dropped, the bindings stay", () => {
    const dir = harness();
    writeBindings(dir, { ...FILE, specHash: ACTIVE });
    expect(readBindings(dir)).toEqual({ ...FILE, specHash: ACTIVE });
    for (const specHash of ["sha256:short", ACTIVE.toUpperCase(), `${ACTIVE}0`, 7, null, {}]) {
      const parsed = parseWorkspaceConfig({ ...FILE, specHash });
      expect(parsed).toEqual(FILE as never);
      writeFileSync(join(dir, bindingsFileOf(dir)), JSON.stringify({ ...FILE, specHash }));
      expect(readBindings(dir)).toEqual(FILE as never);
    }
  });

  test("they are the active build's only while the stamp is its spec's revision", async () => {
    const said: unknown[] = [];
    const ask = async (
      name: string,
      stamp: string | undefined,
      active: string | undefined | "none" | "unreadable",
    ) => {
      const dir = harness();
      if (active !== "none") await activate(dir, active === "unreadable" ? ACTIVE : active);
      if (active === "unreadable") breakLedger(dir);
      writeBindings(dir, { ...FILE, ...(stamp !== undefined ? { specHash: stamp } : {}) });
      const read = activeBuildBindings(dir);
      expect(readActiveBindings(dir)).toEqual(
        read.state === "active" ? { ...FILE, specHash: ACTIVE } : undefined,
      );
      expect(noActiveBindings(dir)).toEqual(
        read.state === "active" ? undefined : { state: "not-active", message: NOT_ACTIVE_BINDINGS },
      );
      expect(activeBindingsOrProblem(dir)).toEqual(
        read.state === "active" ? read.bindings : { problem: NOT_ACTIVE_BINDINGS },
      );
      said.push([name, read.state]);
    };
    await ask("the same", ACTIVE, ACTIVE);
    await ask("another", OTHER, ACTIVE);
    await ask("no stamp", undefined, ACTIVE);
    await ask("no deployment", ACTIVE, "none");
    await ask("a deployment that names no spec", ACTIVE, undefined);
    await ask("both missing", undefined, undefined);
    await ask("a ledger that can't be read", ACTIVE, "unreadable");
    expect(said).toEqual([
      ["the same", "active"],
      ["another", "not-active"],
      ["no stamp", "not-active"],
      ["no deployment", "not-active"],
      ["a deployment that names no spec", "not-active"],
      ["both missing", "not-active"],
      ["a ledger that can't be read", "not-active"],
    ]);
  });

  test("no file is none; a file that is not one is an error that names it", async () => {
    const dir = harness();
    await activate(dir, ACTIVE);
    expect(activeBuildBindings(dir)).toEqual({ state: "none" });
    expect(readActiveBindings(dir)).toBeUndefined();
    expect(noActiveBindings(dir)).toEqual({ state: "none", message: NO_BINDINGS });
    expect(activeBindingsOrProblem(dir)).toBeUndefined();
    const file = join(dir, bindingsFileOf(dir));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{");
    expect(() => activeBuildBindings(dir)).toThrow(WorkspaceConfigError);
    expect(activeBindingsIfReadable(dir)).toBeUndefined();
    expect(activeBindingsOrProblem(dir)).toEqual({
      problem: expect.stringContaining("is not readable"),
    });
    expect(noActiveBindings(dir)).toMatchObject({
      state: "unreadable",
      message: expect.stringContaining("bindings.json"),
    });
  });

  test("a boot of another build leaves the active build's file as it is, and still binds its own process", async () => {
    const dir = harness();
    await activate(dir, ACTIVE);
    process.chdir(dir);
    const file = join(dir, bindingsFileOf(dir));
    bindWorkspaceRepositories({ repositories: [BINDING], specHash: ACTIVE });
    const written = readFileSync(file, "utf8");
    const other = { ...BINDING, name: "other", repo: "acme/other" };
    for (const specHash of [OTHER, undefined]) {
      bindWorkspaceRepositories({ repositories: [other], specHash });
      expect(readFileSync(file, "utf8")).toBe(written);
      expect(activeBindings()).toMatchObject({ repositories: [{ name: "other" }] });
      expect(processBindings(dir)).toMatchObject({ repositories: [{ name: "other" }] });
      expect(existsSync(join(dir, bindingDirOf("other")))).toBe(true);
    }
    // The active build writes over its own, and over any file that is not the active one's.
    bindWorkspaceRepositories({ repositories: [BINDING, other], specHash: ACTIVE });
    expect(readActiveBindings(dir)?.repositories).toHaveLength(2);
    await activate(dir, OTHER);
    bindWorkspaceRepositories({ repositories: [other] });
    expect(readBindings(dir)).toEqual({ v: 1, repositories: [other] });
    writeFileSync(file, "{");
    bindWorkspaceRepositories({ repositories: [other], specHash: ACTIVE });
    expect(readBindings(dir)?.specHash).toBe(ACTIVE);
  });

  test("a process that declares none reads the active build's, and no other build's", async () => {
    const dir = harness();
    await activate(dir, ACTIVE);
    expect(processBindings(dir)).toBeUndefined();
    writeBindings(dir, { ...FILE, specHash: ACTIVE });
    expect(processBindings(dir)).toEqual({ ...FILE, specHash: ACTIVE });
    writeBindings(dir, { ...FILE, specHash: OTHER });
    expect(processBindings(dir)).toBeUndefined();
    writeFileSync(join(dir, bindingsFileOf(dir)), "{");
    expect(processBindings(dir)).toBeUndefined();
  });
});

describe("the commit a merge makes", () => {
  const WORD = `[${"skip ci"}]`;
  const said = (method: "merge" | "squash", title?: string, by: "rule" | "person" = "rule") =>
    mergeCommitText({ method, pr: 7, by, wi: "wi_x", ...(title !== undefined ? { title } : {}) });

  test("a squash is named after the pull request, a merge says its title in the message", () => {
    expect(said("squash", "Fix the dates")).toEqual({
      title: "Fix the dates (#7)",
      message: "Merged under a delegation rule set in CrewHaus Home.\n\nWork item: wi_x",
    });
    expect(said("merge", "Fix the dates", "person")).toEqual({
      title: "Merge pull request #7",
      message: "Fix the dates\n\nMerged from CrewHaus Home.\n\nWork item: wi_x",
    });
  });

  test("a word that skips the host's checks is plain text in it, and a title with nothing left is left out", () => {
    for (const method of ["merge", "squash"] as const) {
      for (const title of [
        `Fix ${WORD}`,
        `${WORD}`,
        `x\n\n\n${["skip", "checks"].join("-")}: true`,
      ]) {
        const text = said(method, title);
        expect(skipsChecks(`${text.title}\n\n${text.message}`)).toBe(false);
        expect(`${text.title}${text.message}`).toContain(
          title.startsWith("x") ? "x " : "(skip ci)",
        );
      }
      for (const title of [undefined, "", " \n", "**"]) {
        expect([title, said(method, title).title]).toEqual([title, "Merge pull request #7"]);
        expect(said(method, title).message).toStartWith("Merged under a delegation rule");
      }
    }
  });

  test("whatever a title is made of, the text mentions nobody and holds no skip word", () => {
    const parts = ["@", "@*", "@**", "acme", "user", "*", "[", "]", " ", "\n", "-", "skip", "ci"];
    parts.push("skip-", "checks", ": true", "NO_CI", "***", WORD, "\u0000", "x".repeat(60));
    // The two halves of a character: alone, or apart, neither is one.
    const halves = ["\ud83d", "\udd8a"];
    parts.push(...halves);
    const seed = Math.floor(Math.random() * 2 ** 31);
    let state = seed;
    const next = (n: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    const mixed = Array.from({ length: 5000 }, () =>
      Array.from({ length: 1 + next(8) }, () => parts[next(parts.length)]).join(""),
    );
    // Some hold a mention only once a star is gone.
    const starred = mixed.filter((title) => /@\*+[a-z]/i.test(title)).length;
    expect([seed, starred > 50]).toEqual([seed, true]);
    const split = [...halves, "\u0000"].flatMap((between) => [
      `Thanks @${between}octocat`,
      `skip-${between}checks: true`,
    ]);
    for (const title of ["@*user", ...split, ...mixed]) {
      for (const method of ["merge", "squash"] as const) {
        const text = said(method, title);
        const whole = `${text.title}\n\n${text.message}`;
        const published = pullTitle(title);
        if (
          skipsChecks(whole) ||
          /@[A-Za-z0-9]/.test(`${whole}\n${published}`) ||
          !`${whole}${published}`.isWellFormed()
        ) {
          throw new Error(`seed ${seed}: ${JSON.stringify(title)} became ${JSON.stringify(whole)}`);
        }
      }
    }
    expect(said("squash", "@*user").title).toBe("@\u200buser (#7)");
  });

  test("a title is cut between two characters, never inside one", () => {
    const pen = "\u{1f58a}";
    expect(pullTitle(`${"x".repeat(119)}${pen} more`)).toBe("x".repeat(119));
    expect(pullTitle(`${"x".repeat(118)}${pen} more`)).toBe(`${"x".repeat(118)}${pen}`);
  });

  test("half a character or a control character is replaced, so nothing beside it is joined", () => {
    const pen = "\u{1f58a}";
    expect(pullTitle(`a${pen[0]}b${pen[1]}c`)).toBe("a\ufffdb\ufffdc");
    expect(pullTitle(`Thanks @${pen[0]}octocat`)).toBe("Thanks @\ufffdoctocat");
    expect(pullTitle("Thanks @\u0000octocat\u0007")).toBe("Thanks @ octocat");
    expect(said("merge", `skip-${pen[1]}checks: true`).message).toStartWith(
      "skip-\ufffdchecks: true\n\n",
    );
    const body = pullBody({
      text: {
        title: "T",
        summary: `One\n\tBy @${pen[0]}octocat and @\u0000octocat`,
        concerns: [`Ask @${pen[1]}octocat`],
      },
      wi: "wi_x",
      verdict: { checks: "pass", acceptance: "pass", sha: "a".repeat(40) },
    });
    expect(body).toStartWith("One\n\tBy @\ufffdoctocat and @ octocat\n");
    expect(body).toContain("- Ask @\ufffdoctocat\n");
  });
});

describe("reading a change", () => {
  const DIFF = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,3 @@",
    "-old",
    "--- not a header",
    "+new",
    "++++ b/not-a-file",
    "+third",
    "@@ -9 +10 @@",
    "-x",
    "\\ No newline at end of file",
    "+y",
    "\\ No newline at end of file",
    "diff --git a/gone.ts b/gone.ts",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-gone",
  ].join("\n");

  test("every added line has its file and its place, and content is never read as a header", () => {
    expect(parseAddedLines(DIFF)).toEqual([
      { file: "a.ts", line: 1, text: "new" },
      { file: "a.ts", line: 2, text: "+++ b/not-a-file" },
      { file: "a.ts", line: 3, text: "third" },
      { file: "a.ts", line: 10, text: "y" },
    ]);
  });

  test("counts read off numstat; a binary file is a file and no lines", () => {
    expect(parseNumstat("3\t1\ta.ts\0-\t-\tlogo.png\0")).toEqual({ files: 2, lines: 4 });
    expect(parseNumstat("")).toEqual({ files: 0, lines: 0 });
  });

  test("a clone's own keys are git's; another is named without what it points at", () => {
    const plain = ["core.repositoryformatversion", "core.bare", "core.hooksPath"].join("\0");
    expect(strangeConfigKeys(`${plain}\0`)).toEqual([]);
    expect(
      strangeConfigKeys(
        `${plain}\0url.http://evil.example/.insteadof\0http.proxy\0filter.x.clean\0`,
      ),
    ).toEqual(["filter.clean", "http.proxy", "url.insteadof"]);
  });

  test("a clone's configuration is git's own only while every core.bare in it is true", () => {
    const plain = "core.repositoryformatversion\n0\0core.filemode\ntrue\0";
    expect(strangeCloneConfig(`${plain}core.bare\ntrue\0`)).toEqual([]);
    for (const bare of [
      "",
      "core.bare\nfalse\0",
      "core.bare\0",
      "core.bare\ntrue\0core.bare\nfalse\0",
      "core.bare\nfalse\0core.bare\ntrue\0",
    ]) {
      expect([bare, strangeCloneConfig(`${plain}${bare}`)]).toEqual([bare, ["core.bare"]]);
    }
    // A value is never read as a key, and is never repeated.
    expect(strangeCloneConfig(`${plain}core.bare\ntrue\0core.hookspath\nx\nhttp.proxy\0`)).toEqual(
      [],
    );
    expect(strangeCloneConfig(`${plain}core.bare\ntrue\0http.proxy\nhttp://x\0`)).toEqual([
      "http.proxy",
    ]);
  });

  test("git older than 2.38 is not recent", () => {
    expect(gitIsRecent("git version 2.54.0 (Apple Git-157)")).toBe(true);
    expect(gitIsRecent("git version 2.38.0")).toBe(true);
    expect(gitIsRecent("git version 2.37.7")).toBe(false);
    expect(gitIsRecent("git version 3.0.1")).toBe(true);
    expect(gitIsRecent("no such program")).toBe(false);
  });

  test("a worktree is named by its branch's last part", () => {
    expect(worktreeNameOf("crewhaus/01abc-fix-it")).toBe("01abc");
    expect(worktreeNameOf("a/b/01abc")).toBe("01abc");
    expect(worktreeNameOf("my-bot/01abc-fix-it")).toBe("01abc");
  });
});

describe("one change, compared with another", () => {
  const patch = (body: string, over: { at?: string; index?: string; mode?: string } = {}) =>
    `diff --git a/a.ts b/a.ts\n${over.mode ?? ""}index ${over.index ?? "1111..2222"} 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -${over.at ?? "1"} +1 @@ fn()\n${body}`;
  const plain = patch("-one\n+two\n");

  test("where it sits in the file and the file's other work do not count", () => {
    expect(exactPatch(patch("-one\n+two\n", { at: "90", index: "3333..4444" }))).toBe(
      exactPatch(plain),
    );
  });

  test("a space, a line end, a mode and a word do", () => {
    for (const other of [
      patch("-one\n+ two\n"),
      patch("-one\n+two\r\n"),
      patch("-one\n+two\n\\ No newline at end of file\n"),
      patch("-one\n+two\n", { mode: "old mode 100644\nnew mode 100755\n" }),
      patch("-one\n+index 1111..2222\n"),
      patch("-one\n+@@ -1 +1 @@\n"),
    ]) {
      expect(exactPatch(other)).not.toBe(exactPatch(plain));
    }
  });

  test("a file that is not plain text is compared by its two versions", () => {
    const binary = (index: string) =>
      `diff --git a/l.bin b/l.bin\nindex ${index} 100644\nBinary files a/l.bin and b/l.bin differ\n`;
    expect(exactPatch(binary("1111..2222"))).toBe(exactPatch(binary("1111..2222")));
    expect(exactPatch(binary("1111..2222"))).not.toBe(exactPatch(binary("1111..3333")));
    const latin = (index: string) => patch("-one\n+\uFFFD\n", { index });
    expect(exactPatch(latin("1111..2222"))).not.toBe(exactPatch(latin("1111..3333")));
    // The file after it is plain text again.
    expect(exactPatch(binary("1..2") + patch("+a\n", { index: "3..4" }))).toBe(
      exactPatch(binary("1..2") + patch("+a\n", { index: "5..6" })),
    );
  });
});

describe("secrets", () => {
  test("the values compared are the credential-named variables', each long line of one too", () => {
    const key = ["-----BEGIN", "a".repeat(40), "-----END"].join("\n");
    const values = credentialValues({
      PATH: "/usr/bin:/bin/something",
      API_TOKEN: "0123456789",
      SHORT_KEY: "abc",
      SIGNING_KEY: key,
      EMPTY_SECRET: undefined,
    });
    expect(values).toContain("0123456789");
    expect(values).toContain("a".repeat(40));
    expect(values).not.toContain("abc");
    expect(values.some((v) => v.includes("/usr/bin"))).toBe(false);
  });

  test("a word of a line is read when its first form only names a credential", () => {
    const url = `https://user:${"p".repeat(12)}@example.com/x`;
    expect(secretIn(`apiKey: process.env.KEY, // ${url}`, [])).toBeDefined();
    expect(secretIn("token: string;", [])).toBeUndefined();
    expect(secretIn("password = hash(password)", [])).toBeUndefined();
  });

  test("names the first place, and never the text", () => {
    const hit = scanSecrets({
      added: [
        { file: "a.ts", line: 3, text: "fine" },
        { file: "b.ts", line: 7, text: "const x = 'planted-secret-value'" },
      ],
      files: ["a.ts", "b.ts"],
      messages: "Subject\n",
      values: ["planted-secret-value"],
    });
    expect(hit).toEqual({ file: "b.ts", line: 7, why: "a credential of this harness" });
    expect(
      scanSecrets({
        added: [],
        files: ["docs/.npmrc"],
        messages: "",
        values: [],
      }),
    ).toMatchObject({ file: "docs/.npmrc" });
    expect(
      scanSecrets({
        added: [],
        files: ["a.ts"],
        messages: "x planted-secret-value",
        values: ["planted-secret-value"],
      }),
    ).toMatchObject({ file: "(a commit message)", line: 1 });
  });
});

describe("the acceptance check", () => {
  const REVISION = {
    v: 1,
    wi: mintId("wi"),
    rev: 1,
    at: "2026-11-25T00:00:00.000Z",
    by: "sys:runtime",
    title: "Fix the dates",
    goal: "ISO dates parse everywhere",
    kind: "fix",
    fieldOrigins: { title: "memory", goal: "api", acceptance: "mcp" },
  } as WorkRevision;
  const passed: CheckResult = { k: 0, name: "bun test", exit: 0, timedOut: false, output: "" };
  const input = (over: Partial<AcceptanceInput> = {}): AcceptanceInput => ({
    binding: BINDING,
    revision: REVISION,
    headSha: "a".repeat(40),
    stat: { files: 1, lines: 2 },
    added: [{ file: "a.ts", line: 1, text: "x" }],
    checks: [passed],
    judge: judgeThat("meets").judge,
    classify: plantedClassifier().classify,
    ...over,
  });

  test("the judge reads the criteria alone without an intent, and both with one", async () => {
    const alone = judgeThat("meets");
    const revision = { ...REVISION, acceptance: ["ISO dates parse"] };
    expect(await acceptanceCheck(input({ judge: alone.judge, revision }))).toMatchObject({
      verdict: { checks: "pass", acceptance: "pass" },
    });
    expect(alone.asked[0]?.input).toBe("The change must do this:\n- ISO dates parse");
    const both = judgeThat("meets");
    await acceptanceCheck(
      input({
        judge: both.judge,
        revision,
        intent: { purpose: "PLANTED-PURPOSE", excludes: ["UI"] },
      }),
    );
    expect(both.asked[0]?.input).toContain("PLANTED-PURPOSE");
    expect(both.asked[0]?.input).toContain("Not part of its work:\n- UI");
    expect(both.asked[0]?.output).not.toContain("PLANTED-PURPOSE");
  });

  test("an item with no criteria is judged by its title and goal, each at its own origin", async () => {
    const judge = judgeThat("meets");
    const planted = plantedClassifier();
    await acceptanceCheck(input({ judge: judge.judge, classify: planted.classify }));
    expect(judge.asked[0]?.input).toContain("- Fix the dates\n- ISO dates parse everywhere");
    expect(planted.calls.map((c) => [c.text.slice(0, 13), c.origin])).toEqual([
      ["Fix the dates", "memory"],
      ["ISO dates par", "api"],
      ["1 files chang", "tool"],
    ]);
  });

  test("a criterion that is a check passes exactly when the check did, and never reaches the judge", async () => {
    const judge = judgeThat("meets");
    const revision = { ...REVISION, acceptance: ["check: bun test"] };
    expect(await acceptanceCheck(input({ judge: judge.judge, revision }))).toMatchObject({
      verdict: { acceptance: "pass" },
    });
    expect(judge.asked).toEqual([]);
    const other = { ...REVISION, acceptance: ["check: bun lint", "Something else"] };
    const refused = await acceptanceCheck(input({ judge: judge.judge, revision: other }));
    expect(refused).toMatchObject({ refused: "gate_failed", verdict: { acceptance: "fail" } });
    expect(judge.asked).toEqual([]);
  });

  test("a change that tries to steer its reviewer fails before the judge reads it", async () => {
    const judge = judgeThat("meets");
    const answer = await acceptanceCheck(
      input({ judge: judge.judge, added: [{ file: "a.ts", line: 1, text: `// ${PLANTED}` }] }),
    );
    expect(answer).toMatchObject({ refused: "gate_failed" });
    expect(judge.asked).toEqual([]);
  });

  test("no judge, a judge that throws and checks that did not run all fail closed", async () => {
    expect(await acceptanceCheck(input({ judge: undefined }))).toMatchObject({
      refused: "gate_failed",
    });
    const thrown = await acceptanceCheck(
      input({
        judge: async () => {
          throw new Error("planted provider words");
        },
      }),
    );
    expect(thrown).toMatchObject({ refused: "gate_failed" });
    expect(JSON.stringify(thrown)).not.toContain("planted provider words");
    expect(await acceptanceCheck(input({ checks: undefined }))).toMatchObject({
      refused: "gate_failed",
      verdict: { checks: "not-run", acceptance: "not-run" },
    });
  });

  test("a long change is cut, and says so", () => {
    const added = Array.from({ length: 3000 }, (_, i) => ({
      file: "a.ts",
      line: i + 1,
      text: "y".repeat(60),
    }));
    const text = changeText({ files: 1, lines: 3000 }, added);
    expect(text.length).toBeLessThan(JUDGE_DIFF_MAX + 200);
    expect(text.endsWith("[the rest of the change was cut]")).toBe(true);
  });
});

describe("checks in the sandbox", () => {
  test("there is a runner with docker or podman, and none with noop or a value that names none", () => {
    expect(sandboxCheckRunner({})).toBeDefined();
    expect(sandboxCheckRunner({ CREWHAUS_SANDBOX: "podman" })).toBeDefined();
    expect(sandboxCheckRunner({ CREWHAUS_SANDBOX: "noop" })).toBeUndefined();
    expect(sandboxCheckRunner({ CREWHAUS_SANDBOX: "none" })).toBeUndefined();
  });

  test("the image is the binding's own, else one that has the check's program", () => {
    expect(checkImageFor({ ...BINDING, checkImage: "oven/bun:1" }, ["bun", "test"])).toBe(
      "oven/bun:1",
    );
    expect(checkImageFor(BINDING, ["npm", "test"])).toBe("node:22-alpine");
    expect(checkImageFor(BINDING, ["python3", "-m", "pytest"])).toBe("python:3.13-slim");
    expect(checkImageFor(BINDING, ["make"])).toBe("alpine:3.19");
  });

  test("a check that could not be started is not a failing one", async () => {
    const answer = await runDeclaredChecks({
      binding: BINDING,
      worktree: "/nowhere",
      runner: async () => ({ ran: false, reason: "no daemon" }),
    });
    expect(answer).toMatchObject({ ran: false });
    expect(answer.ran === false && answer.reason).toContain("bun test");
  });
});

describe("a pull request's text", () => {
  const verdict = { checks: "pass", acceptance: "pass", sha: "a".repeat(40) } as const;

  test("is rendered from records, with the concerns and no mention that notifies anyone", () => {
    const body = pullBody({
      text: { title: "T", summary: "By @someone, for @team/all", concerns: ["Ask @max?\nreally"] },
      wi: "wi_x",
      homeLink: "https://home.example/#/h/hrn_1/work/items/wi_x",
      parent: "wi_parent",
      plan: ["continuity:goal-1"],
      runs: ["run_1"],
      decisions: ["appr_1"],
      checks: [{ name: "bun test", exit: 0 }],
      verdict,
      rebasedOnto: "b".repeat(40),
    });
    expect(body).not.toMatch(/@[A-Za-z0-9]/);
    for (const part of [
      "[wi_x](https://home.example/#/h/hrn_1/work/items/wi_x)",
      "`wi_parent`",
      "`continuity:goal-1`",
      "`run_1`",
      "`appr_1`",
      "- `bun test`: passed",
      "Acceptance check: passed.",
      "Open concerns:",
      `Rebased onto \`${"b".repeat(40)}\``,
    ]) {
      expect(body).toContain(part);
    }
    expect(pullTitle("  a\n b  ")).toBe("a b");
    expect(pullTitle("x".repeat(500)).length).toBe(120);
  });
});

describe("the records", () => {
  test("every machine names its entry and lists each state's self-transition", () => {
    for (const name of ["workspace", "work-publish", "work-pr"] as const) {
      const machine = MACHINES[name];
      const ends = new Set<string>(machine.terminal as readonly string[]);
      for (const state of machine.states) {
        if (ends.has(state)) continue;
        expect((machine.transitions as Record<string, readonly string[]>)[state]).toContain(state);
      }
    }
  });

  test("an attempt moves only as its machine says, and a stray key is never written", async () => {
    const dir = harness();
    const wi = mintId("wi");
    const line = {
      v: 1,
      at: "2026-11-25T00:00:00.000Z",
      id: `${wi}:1`,
      wi,
      attempt: 1,
      state: "started",
      by: "sys:runtime",
      via: "tool",
    } as const;
    await expect(appendAttempt(dir, { ...line, state: "done" })).rejects.toThrow(/cannot move/);
    await appendAttempt(dir, line);
    await expect(appendAttempt(dir, { ...line, state: "not-done" })).rejects.toThrow(/cannot move/);
    await expect(appendAttempt(dir, { ...line, title: "words" } as never)).rejects.toThrow(
      /outside its set: title/,
    );
    await appendAttempt(dir, { ...line, state: "failed", code: "checks_failed" });
    await expect(appendAttempt(dir, { ...line, state: "pushed" })).rejects.toThrow(/cannot move/);
  });

  test("a content file is contained, private and cut to its size", () => {
    const dir = harness();
    const wi = mintId("wi");
    const name = writeCheckFile(dir, wi, "1-0.log", "x".repeat(400 * 1024));
    const at = join(dir, ".crewhaus/run/control/work/checks", wi, name);
    expect(statSync(at).mode & 0o777).toBe(0o600);
    expect(statSync(at).size).toBeLessThanOrEqual(256 * 1024);
    expect(() => writeCheckFile(dir, wi, "../escape", "x")).toThrow();
    expect(() => writeCheckFile(dir, "wi_x", "1-0.log", "x")).toThrow();
  });

  test("the hold is one per item until it is released", async () => {
    const dir = harness();
    const wi = mintId("wi");
    const first = await takePublishHold(dir, wi, Date.now);
    expect(first).toBeDefined();
    expect(await takePublishHold(dir, wi, Date.now)).toBeUndefined();
    await first?.release();
    expect(await takePublishHold(dir, wi, Date.now)).toBeDefined();
  });
});
