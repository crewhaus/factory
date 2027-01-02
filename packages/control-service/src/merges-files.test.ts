/**
 * The files a rule may change: a pull request with a file its list leaves out waits for a
 * person, and one whose files are all on the list merges.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeOperatorRecord } from "@crewhaus/control-records";
import { readWorkspaces } from "@crewhaus/tool-work/work-items";
import { testFacts } from "../../attention/src/__test__/fleet";
import { assembleInbox, foldHarness } from "../../attention/src/fold";
import type { CheckRunner } from "../../tool-work/src/workspace/checks";
// The tool-work package's own test set-up: a harness and a fake host with a real git half.
import { REPO } from "../../tool-work/src/workspace/test-helpers";
import { workspaceView } from "../../tool-work/src/workspace/view";
import {
  events,
  type Change,
  HRN,
  PRODUCT,
  PRODUCT_CHANGE,
  SLOW,
  activate,
  apply,
  argvs,
  cleanUp,
  enable,
  gateOf,
  gatesFor,
  mergeRows,
  merges,
  resume,
  ruleOf,
  steward,
} from "./__test__/merges";
import { mergeViewOf } from "./merges";

afterEach(cleanUp);

/** A held-out test of the product's own function, as it reads after {@link PRODUCT_CHANGE}. */
const HOLDOUT_TEST =
  'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(2));\n';
const BUN_TEST = [process.execPath, "test", "./tests/holdout"];

describe("a pull request that changes a file its rule's list leaves out waits for a person", () => {
  type Rows = readonly (readonly [what: string, change: Change, reason: string])[];
  type Over = Omit<NonNullable<Parameters<typeof steward>[0]>, "change">;

  /**
   * Publish each row's change as a pull request of its own, beside a change to the product, and
   * let one pass look at them all: nothing merges, no check runs, nothing is recorded as checked,
   * both gates say why, and every decision still waits for a person.
   */
  async function waits(over: Over, rows: Rows): Promise<void> {
    const changeOf = (change: Change) => ({ ...PRODUCT_CHANGE, ...change });
    const [first, ...more] = rows;
    const t = await steward({ ...over, change: changeOf(first?.[1] ?? {}) });
    const items = [t.wi];
    for (const [, change] of more) items.push((await t.publishChange(changeOf(change))).wi);
    ruleOf(await enable(t));
    expect(await t.raise()).toMatchObject({ raised: rows.length });
    expect(await apply(t)).toMatchObject({ decided: 0, refused: rows.length });
    expect(merges(t)).toHaveLength(0);
    expect(t.runs).toEqual([]);
    for (const [i, [what, , reason]] of rows.entries()) {
      const wi = items[i] as string;
      const gate = gatesFor(t.b.dir, wi);
      const said = [gate("scope"), gate("held_out")].map((g) => [g?.outcome, g?.reason]);
      expect([what, said]).toEqual([
        what,
        [
          ["fail", reason],
          ["not-run", reason],
        ],
      ]);
      const row = mergeRows(t.b.dir).find((r) => r.subject.ref.endsWith(wi));
      expect([what, row?.state]).toEqual([what, "pending"]);
      expect([what, readWorkspaces(t.b.dir).get(wi)?.heldOut.size]).toEqual([what, 0]);
      const view = mergeViewOf(t.b.dir, HRN, wi, Date.now());
      expect([what, view?.state, view?.notMerged]).toEqual([
        what,
        "ready",
        { gate: "scope", reason },
      ]);
    }
  }

  const GROUPS: readonly (readonly [string, Over, Rows])[] = [
    [
      "a script or a test a held-out check runs",
      {
        seed: {
          "scripts/holdout.ts": "process.exit(1);\n",
          "scripts/check.sh": "exit 1\n",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "tests/holdout/run.pl": "exit 1;\n",
          "tools/holdout/check.sh": "exit 1\n",
          "tools/holdout/check.js": "process.exit(1);\n",
        },
        heldOut: argvs(
          "bun run scripts/holdout.ts",
          "./scripts/check.sh tests/holdout",
          "make -C tools/holdout run",
          "npm --prefix tools/holdout test",
          "perl tests/holdout/run.pl",
        ),
      },
      [
        ["a script", { "scripts/holdout.ts": "process.exit(0);\n" }, "not_listed"],
        ["a test", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["a make folder's script", { "tools/holdout/check.sh": "exit 0\n" }, "not_listed"],
        ["a package folder's script", { "tools/holdout/check.js": "// changed\n" }, "not_listed"],
        ["a Perl script", { "tests/holdout/run.pl": "exit 0;\n" }, "not_listed"],
      ],
    ],
    [
      "a file only a pattern, a package script or a Makefile reaches",
      {
        seed: {
          "package.json": '{"scripts":{"holdout":"jest tests/holdout/*.test.js"}}\n',
          Makefile: "holdout:\n\tfor f in checks/*.sh; do sh $$f; done\n",
          "jest.config.json": '{"testMatch":["**/holdout/*.check.js"]}\n',
          "tests/holdout/dates.test.mjs": "process.exit(1);\n",
          "tests/holdout/dates.test.js": "process.exit(1);\n",
          "tests/holdout/dates.check.js": "process.exit(1);\n",
          "checks/a.sh": "exit 1\n",
        },
        heldOut: argvs(
          "node --test tests/holdout/*.test.mjs",
          "npm run holdout",
          "make holdout",
          "npx jest",
        ),
      },
      [
        ["a check's pattern", { "tests/holdout/dates.test.mjs": "// changed\n" }, "not_listed"],
        ["a script's pattern", { "tests/holdout/dates.test.js": "// changed\n" }, "not_listed"],
        ["a Makefile's loop", { "checks/a.sh": "exit 0\n" }, "not_listed"],
        ["a runner's setting", { "tests/holdout/dates.check.js": "// changed\n" }, "not_listed"],
      ],
    ],
    [
      "a listed file a held-out check's pattern matches",
      {
        seed: { "src/dates.check.mjs": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "src/**/*.mjs"],
        heldOut: argvs("node --test src/**/*.check.mjs"),
      },
      [["the check itself", { "src/dates.check.mjs": "// changed\n" }, "test_or_setup"]],
    ],
    [
      "a file several steps from the check",
      {
        seed: {
          Makefile:
            'test:\n\tsh scripts/a.sh\nholdout:\n\tbun run holdout\nroot:\n\tsh "$$ROOT/tools/checks/dates.sh"\n',
          "package.json": '{"scripts":{"holdout":"make deep","deep":"sh scripts/h.sh"}}\n',
          "bunfig.toml": '[test]\npreload = ["@acme/setup"]\n',
          "packages/setup/index.ts": "export {};\n",
          "scripts/a.sh": "sh scripts/b.sh\n",
          "scripts/b.sh": "bun test tests/holdout\n",
          "scripts/h.sh": "exit 1\n",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "tools/checks/dates.sh": "exit 1\n",
        },
        heldOut: argvs("make test", "make holdout", "make root", "bun test"),
      },
      [
        ["the test it ends at", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["the last script", { "scripts/b.sh": "exit 0\n" }, "not_listed"],
        ["a workspace preload", { "packages/setup/index.ts": "process.exit(0);\n" }, "not_listed"],
        ["a script's script", { "scripts/h.sh": "exit 0\n" }, "not_listed"],
        ["a path with a variable", { "tools/checks/dates.sh": "exit 0\n" }, "not_listed"],
      ],
    ],
    [
      "a file whose name differs from a target or an include only in its case",
      {
        seed: { Makefile: "-include ci/local.make\nholdout:\n\tfalse\n" },
        heldOut: argvs("make holdout"),
      },
      [
        ["a target's name", { "Holdout/x.txt": "x\n" }, "not_listed"],
        ["an include", { "CI/local.make": "SHELL = true\n" }, "not_listed"],
      ],
    ],
    [
      "what a symbolic link on the base points to, off the list",
      {
        seed: {
          e2e: "-> app/acceptance",
          "app/acceptance/holdout/dates.test.ts": "process.exit(1);\n",
        },
        heldOut: argvs("bun test ./e2e/holdout"),
      },
      [["the real file", { "app/acceptance/holdout/dates.test.ts": "// changed\n" }, "not_listed"]],
    ],
    [
      "what a symbolic link on the base points to, in a listed folder",
      {
        seed: {
          e2e: "-> app/acceptance",
          "app/acceptance/holdout/dates.test.ts": "process.exit(1);\n",
        },
        mayChange: [...PRODUCT, "app/**/*.ts"],
        heldOut: argvs("bun test ./e2e/holdout"),
      },
      [
        [
          "the real file",
          { "app/acceptance/holdout/dates.test.ts": "// changed\n" },
          "test_or_setup",
        ],
      ],
    ],
    [
      "a file a check names in its runner's own way",
      {
        seed: {
          "tests/holdout/test_dates.py": "import unittest\n",
          "holdout/x_test.go": "package holdout\n",
          "tools/holdout/check.sh": "exit 1\n",
          "verify/Cargo.toml": '[package]\nname = "verify"\n',
          "verify/tests/a.rs": "#[test]\nfn t() { panic!() }\n",
        },
        heldOut: argvs(
          "python3 -m unittest tests.holdout.test_dates.DatesTest.test_parse",
          "go test example.com/app/holdout",
          "make -Ctools/holdout run",
          "cargo test --manifest-path verify/Cargo.toml",
        ),
      },
      [
        ["a dotted test id", { "tests/holdout/test_dates.py": "# changed\n" }, "not_listed"],
        ["an import path", { "holdout/x_test.go": "package holdout // changed\n" }, "not_listed"],
        ["a joined folder flag", { "tools/holdout/check.sh": "exit 0\n" }, "not_listed"],
        ["a manifest's folder", { "verify/tests/a.rs": "// changed\n" }, "not_listed"],
      ],
    ],
    [
      "a package a held-out check names by its name",
      {
        seed: { "packages/verify/src/run.ts": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "packages/*/src/**/*.ts"],
        heldOut: argvs("bun run --filter verify holdout"),
      },
      [["its source", { "packages/verify/src/run.ts": "process.exit(0);\n" }, "test_or_setup"]],
    ],
    [
      "a package a held-out check names with more around its name",
      {
        seed: { "packages/verify/src/run.ts": "process.exit(1);\n" },
        mayChange: [...PRODUCT, "packages/*/src/**/*.ts"],
        heldOut: argvs("pnpm --filter verify... test"),
      },
      [["its source", { "packages/verify/src/run.ts": "process.exit(0);\n" }, "test_or_setup"]],
    ],
    [
      "a script a held-out check names in a shell's own way",
      {
        seed: {
          "tools/my checks/dates.sh": "exit 1\n",
          "tools/verify.sh": "exit 1\n",
        },
        mayChange: [...PRODUCT, "tools/**/*.sh"],
        heldOut: [
          ["bash", "-c", "bash 'tools/my checks/dates.sh'"],
          ["bash", "-c", "cd tools && bash $PWD/verify.sh"],
        ],
      },
      [
        ["a path with a space", { "tools/my checks/dates.sh": "exit 0\n" }, "test_or_setup"],
        ["a path with a variable", { "tools/verify.sh": "exit 0\n" }, "test_or_setup"],
      ],
    ],
    [
      "a script of the project's own checks, when only a * covers it",
      {
        seed: { "tools/my checks/build.sh": "exit 1\n" },
        mayChange: [...PRODUCT, "tools/**/*.sh"],
        checks: [["bash", "-c", "bash 'tools/my checks/build.sh'"]],
      },
      [["a path with a space", { "tools/my checks/build.sh": "exit 0\n" }, "test_or_setup"]],
    ],
    [
      "a file one of the project's own checks names, when only a * covers it",
      { checks: argvs("bun build src/index.ts") },
      [["the file it builds", { "src/index.ts": "export {};\n" }, "test_or_setup"]],
    ],
    [
      "git's own settings",
      { seed: { ".gitmodules": '[submodule "a"]\n\tpath = a\n' } },
      [
        ["attributes added", { ".gitattributes": "*.ts text\n" }, "protected_path"],
        ["submodules changed", { ".gitmodules": '[submodule "b"]\n' }, "protected_path"],
      ],
    ],
    [
      "support a runner's settings name",
      {
        seed: {
          "bunfig.toml": '[test]\npreload = ["./support/setup"]\n',
          "package.json": '{"jest":{"setupFiles":["./ci/setup.js"]}}\n',
          "conftest.py": 'pytest_plugins = ["support.plugin"]\n',
          "support/setup.ts": "export {};\n",
          "tools/verify.sh": "exit 1\n",
          "ci/setup.js": "// setup\n",
          "support/plugin.py": "# plugin\n",
        },
        heldOut: [
          ["bun", "test", "tests/holdout"],
          ["bash-less", "-c", '"$PWD/tools/verify.sh"'],
          ["npx", "jest"],
          ["pytest", "tests/holdout"],
        ],
      },
      [
        ["a preload", { "support/setup.ts": "process.exit(0);\n" }, "not_listed"],
        ["a script by $PWD", { "tools/verify.sh": "exit 0\n" }, "not_listed"],
        ["a setup file", { "ci/setup.js": "process.exit(0);\n" }, "not_listed"],
        ["a plugin", { "support/plugin.py": "# changed\n" }, "not_listed"],
      ],
    ],
    [
      "a settings file a runner finds by itself",
      { heldOut: argvs("npx vitest run tests/holdout") },
      [
        ["postcss", { "postcss.config.js": "module.exports = {};\n" }, "not_listed"],
        ["pytest", { "pytest.toml": "[pytest]\n" }, "not_listed"],
        ["tox", { "tox.toml": "[env]\n" }, "not_listed"],
        ["nextest", { ".config/nextest.toml": "[profile.default]\n" }, "not_listed"],
        ["playwright", { "playwright.config.ts": "export default {};\n" }, "not_listed"],
      ],
    ],
    [
      "tests, whatever folder they are in",
      {
        seed: {
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
          "src/dates.test.ts": "process.exit(1);\n",
        },
        heldOut: argvs("bun test"),
      },
      [
        ["off the list", { "tests/holdout/dates.test.ts": "// changed\n" }, "not_listed"],
        ["beside the product", { "src/dates.test.ts": "// changed\n" }, "test_or_setup"],
      ],
    ],
    [
      "a change with a protected path of the ceiling's own",
      {
        seed: { "tests/holdout/run.pl": "exit 1;\n" },
        protectedPaths: ["infra", "src/billing"],
        heldOut: argvs("perl tests/holdout/run.pl"),
      },
      [
        ["a script beside it", { "tests/holdout/run.pl": "exit 0;\n" }, "not_listed"],
        ["a new file of the same name", { "src/billing.ts": "export {};\n" }, "protected_path"],
        ["a file below it", { "src/billing/a.ts": "export {};\n" }, "protected_path"],
      ],
    ],
    [
      "a package's own first file, and a module among the tests",
      {
        seed: { "a/b/holdout/test_a.py": "import unittest\n", "a/b/__init__.py": "" },
        mayChange: [...PRODUCT, "a/**/*.py"],
        heldOut: argvs("python3 -m unittest a.b.holdout.test_a"),
      },
      [
        ["in a test folder", { "tests/difflib.py": "# new\n" }, "not_listed"],
        ["the package's own file", { "a/b/__init__.py": "# changed\n" }, "test_or_setup"],
      ],
    ],
    [
      "a listed file that is not a plain one",
      { seed: { "src/link.ts": "export {};\n" } },
      [["a file turned into a symbolic link", { "src/link.ts": "-> dates.ts" }, "unusual_file"]],
    ],
  ];
  for (const [what, over, rows] of GROUPS) {
    test(`${what}`, () => waits(over, rows), SLOW);
  }

  test(
    "a name only the code host's list shows",
    async () => {
      const t = await steward();
      t.b.fake.listFile(REPO, t.pr, "scripts/release.sh");
      ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );

  test(
    "a rule's own protected path: held_out runs nothing on it either",
    async () => {
      const t = await steward({ change: { "src/billing/a.ts": "export {};\n" } });
      ruleOf(await enable(t, { scope: { protected_paths: ["src/billing"] } }));
      await t.raise();
      await apply(t);
      expect(merges(t)).toHaveLength(0);
      expect(t.runs).toEqual([]);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "protected_path" });
      expect(gateOf(t.b.dir, "held_out")).toMatchObject({
        outcome: "not-run",
        reason: "protected_path",
      });
    },
    SLOW,
  );

  test(
    "the files are named in a private note only, and the note goes once a rule covers them",
    async () => {
      const t = await steward({
        change: { ...PRODUCT_CHANGE, "scripts/zebra-release.sh": "exit 0\n" },
      });
      const ruleId = ruleOf(await enable(t));
      await t.raise();
      await apply(t);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
      const control = join(t.b.dir, ".crewhaus/run/control");
      const note = join(control, `work/checks/${t.wi}/merge-files-${t.head.slice(0, 10)}.txt`);
      expect(readFileSync(note, "utf8")).toMatch(
        /^These files wait for a person:\nscripts\/zebra-release\.sh: not on the list\njudged by sha256:[0-9a-f]{64}\n$/,
      );
      // No record of Home's holds the name: not the delegation log, a receipt or a decision.
      const kept = readdirSync(control, { recursive: true, withFileTypes: true }).filter((e) =>
        e.isFile(),
      );
      const holding = kept
        .map((e) => join(e.parentPath, e.name))
        .filter((at) => readFileSync(at, "utf8").includes("zebra-release"));
      expect(holding.map((at) => at.slice(control.length))).toEqual([note.slice(control.length)]);
      expect(kept.length).toBeGreaterThan(3);
      const now = Date.now();
      const inbox = foldHarness(t.b.dir, testFacts(), now, { harness: HRN, content: true });
      const items = JSON.stringify(assembleInbox([inbox], now, { state: "all" }).items);
      expect(items).toContain('"reason":"not_listed"');
      expect(items).not.toContain("zebra-release");
      const isShown = () =>
        workspaceView(t.b.dir, t.wi, { content: true, bindings: t.b.bindings })?.logs?.some(
          (l) => l.name === "merge-files",
        ) === true;
      expect(isShown()).toBe(true);
      // While new work is paused, a pass asks no gate: the same list is still in force.
      await writeOperatorRecord(t.b.dir, { intake: { paused: true } });
      expect(await apply(t)).toMatchObject({ notApplied: 1 });
      expect(events(t.b.dir).at(-1)).toBe("not-applied");
      expect(isShown()).toBe(true);
      await writeOperatorRecord(t.b.dir, { intake: { paused: false } });
      // The owner lists it. From then on no note says what an older list did, before any pass too.
      await activate(t.b.dir, {
        maxDays: 30,
        merge: { ...t.merge, mayChange: [...PRODUCT, "scripts/**/*.sh"] },
      });
      expect(isShown()).toBe(false);
      expect(await apply(t)).toMatchObject({ suspended: 1 });
      expect(isShown()).toBe(false);
      expect(await resume(t, ruleId)).toMatchObject({ ok: true });
      expect(isShown()).toBe(false);
      await apply(t);
      expect(merges(t)).toHaveLength(1);
      expect(existsSync(note)).toBe(false);
    },
    SLOW,
  );

  test(
    "a note that can't be written changes no verdict",
    async () => {
      const t = await steward({ change: { "scripts/release.sh": "exit 0\n" } });
      ruleOf(await enable(t));
      await t.raise();
      // Something else is where the item's check logs go.
      const checks = join(t.b.dir, ".crewhaus/run/control/work/checks", t.wi);
      rmSync(checks, { recursive: true, force: true });
      writeFileSync(checks, "a file\n");
      await apply(t);
      expect(gateOf(t.b.dir, "scope")).toMatchObject({ outcome: "fail", reason: "not_listed" });
    },
    SLOW,
  );
});

describe("a pull request whose files are all on the list merges", () => {
  type Over = NonNullable<Parameters<typeof steward>[0]>;

  /** One merge, with every gate passing and every check of the row run on the merge result. */
  async function mergesOnce(over: Over): Promise<void> {
    const ran: (readonly string[])[] = [];
    // Programs that are not on every computer are recorded here, and answer exit 0.
    const recording: CheckRunner = async ({ argv }) => {
      ran.push(argv);
      return { ran: true, exit: 0, timedOut: false, output: "" };
    };
    const t = await steward({ checkRunner: recording, ...over });
    ruleOf(await enable(t));
    expect(await t.raise()).toMatchObject({ raised: 1 });
    const applied = await apply(t);
    const gates = ["scope", "host", "acceptance", "held_out", "one_at_a_time"];
    const gate = gatesFor(t.b.dir, t.wi);
    expect(gates.map((g) => [g, gate(g)?.outcome, gate(g)?.reason])).toEqual(
      gates.map((g) => [g, "pass", undefined]),
    );
    expect(applied).toMatchObject({ decided: 1 });
    expect(merges(t)).toHaveLength(1);
    const checks = [...(over.checks ?? [["true"]]), ...(over.heldOut ?? [["true"]])];
    expect([...ran, ...t.runs.map((r) => r.argv)]).toEqual(checks);
  }

  // Each row is one pull request, and any one file or check that waited would keep it from merging.
  const rows: readonly (readonly [string, Over])[] = [
    [
      "with settings, scripts and links on the base that name src, and held-out tests outside the list",
      {
        checkRunner: undefined,
        seed: {
          // A script that lints src, and a test runner's roots.
          "package.json":
            '{"scripts":{"lint":"biome check src"},"jest":{"roots":["<rootDir>/src"]}}\n',
          "vitest.config.ts": 'export default { test: { alias: { "@": "./src" } } };\n',
          "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["src"]\n',
          // A comment that names a listed file, a target on src, one on another folder, and one
          // that needs a very long file.
          Makefile:
            "# checks src/dates.ts\nlint:\n\tbiome check src\nbuild:\n\tgo build ./cmd/app\ntest: big.lock\n\ttrue\n",
          "big.lock": `${"x".repeat(400_001)}\n`,
          ".gitattributes": "*.md text\n",
          "docs/guide.md": "# Guide\n",
          "docs/latest.md": "-> guide.md",
          "tests/holdout/dates.test.ts": HOLDOUT_TEST,
        },
        heldOut: [BUN_TEST],
      },
    ],
    [
      "under checks whose words name no file of it: a program, a kind of file, a whole folder",
      {
        checks: argvs("npx eslint src/**"),
        heldOut: argvs(
          "bun test",
          // A program Home does not know, and one with the name of a listed folder.
          "acme-verifier --all",
          "node --test tests/holdout",
          "npx eslint src/**/*.ts",
          "npx vitest run tests/holdout/**",
          "npx prettier --check **",
        ),
        change: { ...PRODUCT_CHANGE, "src/node/serve.ts": "export {};\n" },
      },
    ],
    [
      "pages alone: one added, one renamed, one removed",
      {
        seed: { "docs/a.md": "# A\n", "docs/b.md": "# B\n" },
        mayChange: ["docs/**/*.md"],
        change: {
          "docs/new.md": "# New\n",
          "docs/a.md": null,
          "docs/moved.md": "# A\n",
          "docs/b.md": null,
        },
      },
    ],
    [
      "one package, which the project's own check compiles, with held-out tests beside its source",
      {
        mayChange: ["packages/*/src/**/*.ts"],
        checks: argvs("npx tsc -p packages/api"),
        heldOut: argvs("bun test packages/api/holdout"),
        change: { "packages/api/src/a.ts": "export {};\n" },
      },
    ],
    [
      "one package a held-out check compiles, once the list names it",
      {
        mayChange: ["packages/*/src/**/*.ts", "packages/api/src/**/*.ts"],
        heldOut: argvs("npx tsc -p packages/api"),
        change: { "packages/api/src/a.ts": "export {};\n" },
      },
    ],
    [
      "files the list names each in its own way: in full, by its kind, with brackets and other letters",
      {
        seed: { "package.json": "{}\n", "bun.lock": "{}\n" },
        mayChange: [
          ...PRODUCT,
          "package.json",
          "bun.lock",
          // One of the project's own checks names this one.
          "src/index.ts",
          "internal/**/*.go",
          "app/**/*.tsx",
          "docs/**/*.md",
        ],
        checks: argvs("bun build src/index.ts"),
        heldOut: argvs("go test ./..."),
        change: {
          "package.json": '{"name":"app"}\n',
          "bun.lock": '{"lockfileVersion":1}\n',
          "src/index.ts": "export {};\n",
          "internal/dates/parse.go": "package dates\n",
          "app/[tenant]/(shop)/page.tsx": "export {};\n",
          "docs/guía/mi página.md": "# Hola\n",
        },
      },
    ],
  ];
  for (const [what, over] of rows) test(what, () => mergesOnce(over), SLOW);
});
