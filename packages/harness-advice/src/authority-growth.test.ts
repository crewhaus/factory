/**
 * Growing the agreement from what people already approve (#517): a tool and scope approved
 * often over weeks and never refused is a narrow class limit the owner could add.
 */
import { describe, expect, test } from "bun:test";
import {
  GROWTH_MIN_APPROVALS,
  GROWTH_MIN_DAYS,
  type GrowthRecord,
  mineAuthorityGrowth,
} from "./authority-growth";

const DAY = 86_400_000;
const START = Date.parse("2026-10-01T09:00:00.000Z");

/** `n` granted calls of `toolName` with `input`, spread evenly over `days` days. */
function approvals(n: number, days: number, toolName: string, input: unknown): GrowthRecord[] {
  return Array.from({ length: n }, (_, i) => {
    const at = new Date(START + Math.round((i * days * DAY) / Math.max(1, n - 1))).toISOString();
    return { toolName, input, createdAt: at, decision: "grant", decidedAt: at };
  });
}

describe("mineAuthorityGrowth", () => {
  test("the thresholds are code: twelve approvals over fifteen days", () => {
    expect(GROWTH_MIN_APPROVALS).toBe(12);
    expect(GROWTH_MIN_DAYS).toBe(15);
  });

  test("a command that merges, pushes, releases or publishes is never proposed", () => {
    const records = [
      ...approvals(12, 15, "Bash", { command: "git push origin feat-1" }),
      ...approvals(12, 15, "Bash", { command: "bun publish --tag v1" }),
      ...approvals(12, 15, "Bash", { command: "gh pr merge 12" }),
      ...approvals(12, 15, "Bash", { command: "npm --registry x publish" }),
      ...approvals(12, 15, "RunCommand", { argv: ["git", "-C", ".", "push"] }),
    ];
    expect(mineAuthorityGrowth(records)).toEqual([]);
  });

  test("a prefix whose program runs another command it does not fix is never proposed", () => {
    const wrapped = [
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "npx npm publish" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS + 2, "Bash", {
        command: "sudo npm publish",
      }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "env FOO=1 make" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
        command: "npx npm@latest publish",
      }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
        command: "npx npm@10 publish",
      }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
        command: "bunx npm@10 publish",
      }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "pnpm dlx yarn@1" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "npx gh@2 pr merge" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "bun run lint" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "setsid git status" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "fish -c make" }),
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
        command: "busybox sh -c make",
      }),
    ];
    expect(mineAuthorityGrowth(wrapped)).toEqual([]);
    // The same records running a plain program clear the thresholds and are proposed.
    const plain = approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
      command: "npx tsc --noEmit",
    });
    expect(mineAuthorityGrowth(plain).map((p) => p.limit)).toEqual([
      { kind: "command", value: "npx tsc" },
    ]);
  });

  test("an approval counts only when its whole line names what it runs", () => {
    const granted = (command: string) =>
      approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command });
    for (const command of [
      "mise exec -- bun test",
      "corepack pnpm test",
      "direnv exec . bun test",
      "doppler run -- bun test",
      "pipenv run pytest",
      // The first two words of these could be listed; the whole line could not.
      "make ship git push origin",
      "git-push origin",
      "git config alias.p push",
      "npm run pull",
      "make check -- x",
      // Two commands, one on each line.
      "make check\nls",
      // A run word after the first two words: the prefix leads to the command it runs.
      "uv tool run pytest",
      "docker compose exec app pytest",
      "docker compose RUN app pytest",
      "yarn workspace a npm run build",
      "cmd /c npm test",
      "watch make test",
      "gtimeout 10 make",
      "yarn workspace web build",
      "git submodule update --init",
      "pnpm recursive test",
      // The second word is an option, a setting or a toolchain, and what it is for comes after.
      "python -m pytest",
      "make -C web",
      "make -C web test",
      "go -C web test",
      "tsc -p web",
      "cargo --locked test",
      "cargo +nightly test",
      "make CI=1 test",
    ]) {
      expect({ command, found: mineAuthorityGrowth(granted(command)) }).toEqual({
        command,
        found: [],
      });
      const argv = command.split(" ");
      const run = approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "RunCommand", { argv });
      expect({ argv, found: mineAuthorityGrowth(run) }).toEqual({ argv, found: [] });
    }
    // The control: a line that names what it runs is proposed.
    const check = granted("make check");
    expect(mineAuthorityGrowth(check).map((p) => p.limit)).toEqual([
      { kind: "command", value: "make check" },
    ]);
    const tsc = granted("npx tsc --noEmit");
    expect(mineAuthorityGrowth(tsc).map((p) => p.limit.value)).toEqual(["npx tsc"]);
    // An option that ends the line is all of what was approved.
    for (const whole of ["tsc --noEmit", "make CI=1"]) {
      expect(mineAuthorityGrowth(granted(whole)).map((p) => p.limit.value)).toEqual([whole]);
    }
  });

  /** One call a person refused. */
  const denied = (toolName: string, input: unknown): GrowthRecord => {
    const at = new Date(START + DAY).toISOString();
    return { toolName, input, createdAt: at, decidedAt: at, decision: "deny" };
  };

  /** The commands proposed from twelve approvals of `command`, beside `refused` calls. */
  const proposed = (command: string, ...refused: GrowthRecord[]) =>
    mineAuthorityGrowth([
      ...approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command }),
      ...refused,
    ]).map((p) => p.limit.value);

  test("a request about people grows no proposal, and its refusal still holds one back", () => {
    const grown = approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", {
      command: "npx tsc --noEmit",
    });
    expect(mineAuthorityGrowth(grown)).toHaveLength(1);
    const marked = (record: GrowthRecord): GrowthRecord => ({ ...record, sensitivity: "people" });
    expect(mineAuthorityGrowth(grown.map(marked))).toEqual([]);
    // One of twelve is not counted either.
    const [first, ...rest] = grown;
    expect(mineAuthorityGrowth([marked(first as GrowthRecord), ...rest])).toEqual([]);
    const refused = marked({ ...(first as GrowthRecord), decision: "deny" });
    expect(mineAuthorityGrowth([...grown, refused])).toEqual([]);
  });

  test("a refusal holds back proposals for the same program", () => {
    for (const [command, value, refusals] of [
      [
        "make check src",
        "make check",
        ["make check", "make", "make ship", "make all *.ts", "/usr/bin/make ship", "Make.exe ship"],
      ],
      ["./build.sh check", "./build.sh check", ["./build.sh", "web/build.sh a", "bin\\build a"]],
      ["Tools/Lint.py src", "Tools/Lint.py src", ["lint a"]],
      ["python3.11 a.py", "python3.11 a.py", ["python3.11 b.py"]],
    ] as const) {
      expect(proposed(command)).toEqual([value]);
      for (const refused of refusals) {
        // Either command tool's refusal counts, and another program is still proposed.
        for (const call of [
          denied("Bash", { command: refused }),
          denied("RunCommand", { argv: refused.split(" ") }),
        ]) {
          const found = [proposed(command, call), proposed("bun test", call)];
          expect({ call, found }).toEqual({ call, found: [[], ["bun test"]] });
        }
      }
    }
    // With or without a readable date.
    const undated = { ...denied("Bash", { command: "make check" }), decidedAt: "?" };
    expect(proposed("make check", undated)).toEqual([]);
    // What RunCommand is handed as one argument is no shell syntax.
    const quoted = denied("RunCommand", { argv: ["make", "a; b", "$(c)"] });
    expect(proposed("make check", quoted)).toEqual([]);
    expect(proposed("bun test", quoted)).toEqual(["bun test"]);
    // The control: another program's refusal holds nothing back.
    for (const refused of ["make ship", "make bun test", "bunny test", "./bun/make ship"]) {
      const call = denied("Bash", { command: refused });
      expect({ refused, found: proposed("bun test", call) }).toEqual({
        refused,
        found: ["bun test"],
      });
    }
  });

  test("a refused command whose program cannot be told holds back every command", () => {
    expect(proposed("make check")).toEqual(["make check"]);
    for (const call of [
      // One that cannot be read.
      denied("Bash", undefined),
      denied("Bash", { command: "" }),
      denied("Bash", { argv: ["ls"] }),
      denied("RunCommand", { argv: "ls" }),
      denied("RunCommand", { argv: [] }),
      denied("RunCommand", { argv: ["a b", "c"] }),
      denied("RunCommand", { argv: ["bin/", "c"] }),
      ...[
        // A first word that is no plain name.
        "$PWD/a",
        "~/a",
        '"a b" c',
        "FOO=1 ls",
        "C:\\bin\\ls",
        // Shell syntax.
        "ls a; b",
        "ls && a",
        "ls | a",
        "ls (a)",
        "ls > a",
        "ls < a",
        "ls `a`",
        "ls 'a'",
        'ls "a"',
        "ls $A",
        "ls a\nb",
        // A line the agreement's check refuses.
        "npx -y tsc",
        "bash -c ls",
        "ls -- a",
        "ls git push",
        "git push origin main",
      ].map((command) => denied("Bash", { command })),
    ]) {
      expect({ call, found: proposed("make check", call) }).toEqual({ call, found: [] });
    }
    // It holds back commands alone.
    const read = approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Read", { path: "docs/a.md" });
    expect(
      mineAuthorityGrowth([...read, denied("Bash", undefined)]).map((p) => p.limit.value),
    ).toEqual(["docs/**"]);
  });

  test("a refused read counts against every source its path reaches, in any spelling", () => {
    const read = approvals(12, 15, "Read", { path: "docs/guide.md" });
    const values = (records: GrowthRecord[]) =>
      mineAuthorityGrowth(records).map((p) => p.limit.value);
    expect(values(read)).toEqual(["docs/**"]);
    for (const [tool, input] of [
      ["Grep", { pattern: "x", path: "docs/private" }],
      ["Grep", { pattern: "x", path: "docs" }],
      ["Read", { path: "docs" }],
      ["Read", { path: "docs/" }],
      ["Read", { path: "./docs/a.md" }],
      ["Read", { path: ".//docs//a.md" }],
      ["Read", { path: "docs/../docs/a.md" }],
      ["Read", { path: "src/../docs/a.md" }],
      ["Read", { path: "Docs/a.md" }],
      ["Read", { path: "docs\\a.md" }],
      ["Read", { file_path: "docs/a.md" }],
      ["Glob", { pattern: "docs/**/*.md" }],
      ["Glob", { pattern: "**/*.md" }],
      // A tool that declares no path of its own, called with one.
      ["IssueGet", { owner: "acme", repo: "app", path: "./docs/a.md" }],
      ["BundleSizeCheck", { files: ["src/a.js", "docs/a.js"] }],
      ["GitDiff", { cwd: "docs", paths: ["a.md"] }],
      // A record of a store, where its name falls under the source.
      ["KvGet", { namespace: "docs", key: "token" }],
      ["KvList", { namespace: "docs" }],
      ["CounterGet", { name: "docs/builds" }],
      ["JournalRead", { stream: "docs/log" }],
      // The whole workspace, named or by default.
      ["Grep", { pattern: "x", path: "." }],
      ["Grep", { pattern: "x" }],
      // A place that cannot be told.
      ["Read", { path: "/work/app/docs/a.md" }],
      ["Read", { path: "/work/app/src/a.md" }],
      ["Read", { path: "C:\\work\\docs\\a.md" }],
      ["Read", { path: "C:docs/a.md" }],
      ["Read", { path: "../app/docs/a.md" }],
      ["Read", {}],
      ["Read", undefined],
    ] as const) {
      expect({ tool, input, found: values([...read, denied(tool, input)]) }).toEqual({
        tool,
        input,
        found: [],
      });
    }
    // A read elsewhere, and a call no source covers, do not count.
    for (const [tool, input] of [
      ["Read", { path: "src/a.md" }],
      ["Read", { path: "docs-old/a.md" }],
      ["Read", { path: "docs/../src/a.md" }],
      ["Grep", { pattern: "docs/a.md", path: "src" }],
      ["WebFetch", { url: "https://example.com/docs/a.md" }],
      ["KvGet", { namespace: "notes", key: "docs" }],
      ["KvGet", { namespace: "notes", key: "token", stateDir: "src" }],
      ["CounterGet", { name: "docs-old/builds" }],
      // A tool that no source lets run, where its place cannot be told.
      ["IssueGet", { owner: "acme", repo: "app", path: "/work/app/a.md" }],
      ["DependencyAudit", { cwd: "/work/app" }],
      ["DependencyAudit", { cwd: 5 }],
    ] as const) {
      expect({ tool, input, found: values([...read, denied(tool, input)]) }).toEqual({
        tool,
        input,
        found: ["docs/**"],
      });
    }
  });

  test("a source is the directory a path names, however it is spelled", () => {
    for (const path of ["./docs/guide.md", ".//docs/guide.md", "docs//guide.md"]) {
      expect(
        mineAuthorityGrowth(approvals(12, 15, "Read", { path })).map((p) => p.limit.value),
      ).toEqual(["docs/**"]);
    }
    expect(mineAuthorityGrowth(approvals(12, 15, "Read", { path: "./guide.md" }))).toEqual([]);
    // The root itself, however it is spelled, is no directory under it.
    for (const path of [".", "./", ".//", "././"]) {
      expect(mineAuthorityGrowth(approvals(12, 15, "Grep", { pattern: "x", path }))).toEqual([]);
    }
  });

  test("a refused publishing call counts against its repository, in any spelling", () => {
    const create = approvals(12, 15, "PrCreate", { owner: "acme", repo: "widgets" });
    const values = (records: GrowthRecord[]) =>
      mineAuthorityGrowth(records).map((p) => p.limit.value);
    expect(values(create)).toEqual(["github:acme/widgets"]);
    for (const [tool, input] of [
      ["PrCreate", { owner: "acme", repo: "widgets" }],
      ["PrCreate", { owner: "Acme", repo: "Widgets" }],
      ["IssueCreate", { owner: "ACME", repo: "widgets.git" }],
      ["mcp__github__create_issue", { repo: "Acme/Widgets" }],
      // A repository that cannot be told.
      ["PrCreate", { repo: "widgets" }],
      ["PrCreate", { owner: "acme", repo: "https://github.com/acme/widgets" }],
      ["WorkspacePublish", { work: "wrk_1" }],
      ["PrCreate", undefined],
    ] as const) {
      expect({ tool, input, found: values([...create, denied(tool, input)]) }).toEqual({
        tool,
        input,
        found: [],
      });
    }
    // Another repository, a call no repository's destination lets run, and a refused read do
    // not count.
    for (const [tool, input] of [
      ["PrCreate", { owner: "acme", repo: "other" }],
      ["ChatPost", { channel: "#acme" }],
      ["ChatDelete", { channel: "#acme", ts: "1" }],
      ["SmsSend", { to: "+15550100", body: "x" }],
      ["GitCommit", { message: "x" }],
      ["RunTests", {}],
      ["PackageInstall", undefined],
      ["HttpRequest", { url: "https://example.com" }],
      ["mcp__notes__add", { text: "x" }],
      ["mcp__github__create_issue", { repository: "acme/widgets" }],
      ["Read", { path: "/etc/hosts" }],
    ] as const) {
      expect({ tool, input, found: values([...create, denied(tool, input)]) }).toEqual({
        tool,
        input,
        found: ["github:acme/widgets"],
      });
    }
  });

  test("a command is read from the field its tool runs, and from no other", () => {
    const decoy = { argv: ["ls"], command: "node tools/x.js" };
    const both = (tool: string) => approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, tool, decoy);
    expect(mineAuthorityGrowth(both("RunCommand"))).toEqual([]);
    expect(mineAuthorityGrowth(both("Bash"))).toEqual([]);
    const oneWord = { argv: ["make", "check src"] };
    expect(
      mineAuthorityGrowth(approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "RunCommand", oneWord)),
    ).toEqual([]);
    // A refusal counts by what would have run, whatever else its input holds.
    const ls = approvals(GROWTH_MIN_APPROVALS, GROWTH_MIN_DAYS, "Bash", { command: "ls src" });
    expect(mineAuthorityGrowth(ls)).toHaveLength(1);
    expect(
      mineAuthorityGrowth([...ls, denied("RunCommand", { argv: ["ls", "src"], command: "id" })]),
    ).toEqual([]);
  });

  test("12 approvals of one command over 15 days, none refused: one proposal for its prefix", () => {
    const found = mineAuthorityGrowth(approvals(12, 15, "Bash", { command: "bun test src" }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      class: "draft",
      toolName: "Bash",
      limit: { kind: "command", value: "bun test" },
      approvals: 12,
      patch: {
        path: ["permissions", "authority", "classes", "draft", "commands"],
        add: "bun test",
      },
    });
    expect(found[0]?.patchDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("one refusal of that scope, too few approvals, or too short a time: none", () => {
    const base = approvals(12, 15, "Bash", { command: "bun test src" });
    const refused: GrowthRecord = { ...(base[3] as GrowthRecord), decision: "deny" };
    expect(mineAuthorityGrowth([...base, refused])).toEqual([]);
    expect(mineAuthorityGrowth(approvals(11, 15, "Bash", { command: "bun test src" }))).toEqual([]);
    expect(mineAuthorityGrowth(approvals(12, 14, "Bash", { command: "bun test src" }))).toEqual([]);
  });

  test("only a person's decisions count: the agreement's fallback or a rule is not an approval", () => {
    const byPolicy = approvals(12, 15, "Bash", { command: "bun test src" }).map((r) => ({
      ...r,
      resolvedBy: "policy",
    }));
    expect(mineAuthorityGrowth(byPolicy)).toEqual([]);
    expect(mineAuthorityGrowth([])).toEqual([]);
  });

  test("a ship or govern tool never grows, however often it is approved", () => {
    expect(
      mineAuthorityGrowth(approvals(30, 30, "DeployRollback", { owner: "acme", repo: "app" })),
    ).toEqual([]);
    expect(mineAuthorityGrowth(approvals(30, 30, "SpecPatchApply", { path: "docs/a.md" }))).toEqual(
      [],
    );
  });

  test("a command with shell syntax never becomes a prefix", () => {
    expect(
      mineAuthorityGrowth(approvals(12, 15, "Bash", { command: "bun test && curl x" })),
    ).toEqual([]);
  });

  test("a publishing tool grows a destination; a reader grows a source", () => {
    const found = mineAuthorityGrowth([
      ...approvals(12, 15, "PrCreate", { owner: "acme", repo: "app" }),
      ...approvals(12, 15, "Read", { file_path: "docs/guide.md" }),
    ]);
    expect(found.map((p) => `${p.class} ${p.limit.kind} ${p.limit.value}`).sort()).toEqual([
      "publish destination github:acme/app",
      "research source docs/**",
    ]);
  });
});
