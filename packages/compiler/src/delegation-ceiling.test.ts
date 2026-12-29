/**
 * `permissions.delegation` (#514): the delegation ceiling. Absent, the IR carries no
 * `delegation` key and nothing moves; present, it lowers to `{maxDays}` on every shape
 * that has `permissions:`, moves the policy revision, and moves no emitted byte but the revision
 * of the spec text a bundle binds its repositories with, since
 * no bundle reads it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mergeWaits } from "@crewhaus/ir";
import { policyRevision, specRevision } from "@crewhaus/ir/policy";
import { HARNESS_SETUP_PATHS } from "@crewhaus/permission-engine";
import { parseSpec } from "@crewhaus/spec";
import { CORPUS_TODAY } from "./__fixtures__/delta-090/regenerate";
import { ABSENT_CORPUS } from "./absent-corpus";
import { compile, lower } from "./index";

const RULES = "permissions:\n  rules: []\n";
const CEILING = "permissions:\n  rules: []\n  delegation:\n    max_days: 20\n";
const opts = { today: CORPUS_TODAY };

function permissionsOf(yaml: string): Record<string, unknown> | undefined {
  return (lower(parseSpec(yaml), opts) as unknown as { permissions?: Record<string, unknown> })
    .permissions;
}

describe("the block", () => {
  const cli = ABSENT_CORPUS.cli;
  test("max_days is a whole number from 1 to 90; nothing else is a key", () => {
    for (const bad of ["0", "91", "1.5", '"30"']) {
      expect(() =>
        parseSpec(`${cli}permissions:\n  delegation:\n    max_days: ${bad}\n`),
      ).toThrow();
    }
    expect(() => parseSpec(`${cli}permissions:\n  delegation:\n    merge: {}\n`)).toThrow();
    expect(() => parseSpec(`${cli}permissions:\n  delegation:\n    max_days: 90\n`)).not.toThrow();
    expect(() => parseSpec(`${cli}permissions:\n  delegation: {}\n`)).not.toThrow();
  });
});

describe("absent and present", () => {
  test("absent: the IR's permissions carry no delegation key", () => {
    expect(permissionsOf(ABSENT_CORPUS.cli)).not.toHaveProperty("delegation");
    expect(permissionsOf(`${ABSENT_CORPUS.cli}${RULES}`)).not.toHaveProperty("delegation");
  });

  test("present: the golden, key order included; an empty block takes the default", () => {
    const golden = readFileSync(
      new URL("./__fixtures__/delta-090/delegation.present.ir.json", import.meta.url),
      "utf8",
    );
    const permissions = permissionsOf(
      `${ABSENT_CORPUS.cli}permissions:\n  mode: default\n  rules:\n    - type: alwaysAllow\n      pattern: Read\n  delegation:\n    max_days: 20\n`,
    );
    // JSON text, not deep equality: a reordered key moves the golden.
    expect(`${JSON.stringify(permissions, null, 2)}\n`).toBe(golden);
    expect(
      permissionsOf(`${ABSENT_CORPUS.cli}permissions:\n  delegation: {}\n`)?.["delegation"],
    ).toEqual({
      maxDays: 30,
    });
  });

  test("every shape with permissions emits the same files with and without the ceiling", () => {
    let shapes = 0;
    for (const [target, yaml] of Object.entries(ABSENT_CORPUS)) {
      let declared: string;
      try {
        parseSpec(`${yaml}${CEILING}`);
        declared = `${yaml}${CEILING}`;
      } catch {
        // A shape with no `permissions:` refuses the block, as it refuses the rules.
        expect(() => parseSpec(`${yaml}${RULES}`)).toThrow();
        continue;
      }
      shapes += 1;
      const without = compile(`${yaml}${RULES}`, opts);
      const withCeiling = compile(declared, opts);
      expect([target, withCeiling.files]).toEqual([target, without.files]);
      // A shape no delegated action reaches says so about the ceiling, and nothing else moves.
      const said = withCeiling.warnings.filter((w) => w.path === "permissions.delegation.max_days");
      expect([target, said.length]).toEqual([
        target,
        ["voice", "onchain", "onchain-game"].includes(target) ? 1 : 0,
      ]);
      expect([
        target,
        withCeiling.warnings.filter((w) => w.path !== "permissions.delegation.max_days"),
      ]).toEqual([target, without.warnings]);
      const ir = lower(parseSpec(declared), opts);
      const bare = lower(parseSpec(`${yaml}${RULES}`), opts);
      expect([target, policyRevision(ir) === policyRevision(bare)]).toEqual([target, false]);
      expect(
        (ir as unknown as { permissions: { delegation?: unknown } }).permissions.delegation,
      ).toEqual({
        maxDays: 20,
      });
    }
    expect(shapes).toBeGreaterThanOrEqual(10);
  }, 20_000); // Compiles every shape twice.
});

const REPO = (draft: boolean, extra = "") =>
  `tools: [workspaceOpen]\nrepositories:\n  app:\n    host: github\n    repo: acme/app\n    checks: [[bun, test, test/unit.test.ts]]\n    pull_requests:\n      draft: ${draft}${extra}\n`;
const MERGE = (body: string, list = '["src/**/*.ts"]') =>
  `permissions:\n  delegation:\n    merge:\n      may_change: ${list}\n${body}`;
/** The member without `may_change`. */
const BARE_MERGE = "permissions:\n  delegation:\n    merge:\n      repositories: [app]\n";

describe("the merge member", () => {
  const cli = ABSENT_CORPUS.cli;
  const parses = (yaml: string): string => {
    try {
      parseSpec(yaml);
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  };

  test("each leaf takes its own grammar, with the full key path in what it says", () => {
    const ok = `${cli}${REPO(false)}${MERGE('      repositories: [app]\n      method: rebase\n      max_files: 5\n      max_lines: 100\n      protected_paths: ["test/**", src/billing]\n      held_out_checks: [[bun, run, "test:integration"]]\n      watch: 12h\n')}`;
    expect(parses(ok)).toBe("");
    const bad: readonly [string, string][] = [
      [
        "      repositories: []\n",
        "permissions.delegation.merge.repositories names at least one binding",
      ],
      [
        "      repositories: [App]\n",
        "permissions.delegation.merge.repositories names repositories bindings",
      ],
      [
        "      repositories: [app]\n      method: fast-forward\n",
        "permissions.delegation.merge.method is merge, squash or rebase",
      ],
      [
        "      repositories: [app]\n      max_files: 0\n",
        "permissions.delegation.merge.max_files is at least 1",
      ],
      [
        "      repositories: [app]\n      max_lines: 1.5\n",
        "permissions.delegation.merge.max_lines is a whole number",
      ],
      [
        '      repositories: [app]\n      protected_paths: ["/etc/**"]\n',
        'permissions.delegation.merge.protected_paths: "/etc/**" is not a path inside the repository.',
      ],
      [
        '      repositories: [app]\n      protected_paths: ["../x"]\n',
        'permissions.delegation.merge.protected_paths: "../x" is not a path inside the repository.',
      ],
      ['      repositories: [app]\n      held_out_checks: "bun test"\n', "Expected array"],
      [
        '      repositories: [app]\n      held_out_checks: [[sh, -c, "bun test"]]\n',
        "never a shell",
      ],
      [
        "      repositories: [app]\n      watch: 30m\n",
        'permissions.delegation.merge.watch is a duration from "1h" to "7d"',
      ],
      [
        "      repositories: [app]\n      watch: 8d\n",
        'permissions.delegation.merge.watch is a duration from "1h" to "7d"',
      ],
      ["      repositories: [app]\n      squash_only: true\n", "squash_only"],
    ];
    for (const [body, said] of bad) {
      expect([body, parses(`${cli}${REPO(false)}${MERGE(body)}`)]).toEqual([
        body,
        expect.stringContaining(said),
      ]);
    }
    const many = Array.from({ length: 33 }, (_, i) => `"p${i}/**"`).join(", ");
    expect(
      parses(
        `${cli}${REPO(false)}${MERGE(`      repositories: [app]\n      protected_paths: [${many}]\n`)}`,
      ),
    ).toContain("permissions.delegation.merge.protected_paths lists at most 32 files or folders");
  });

  test("its cross-field checks: a declared hosted binding, ready for review, within its limits", () => {
    expect(parses(`${cli}${MERGE("      repositories: [app]\n")}`)).toContain(
      "a delegated merge needs a hosted repository",
    );
    expect(parses(`${cli}${REPO(true)}${MERGE("      repositories: [app]\n")}`)).toContain(
      "delegated merges need pull requests opened ready for review",
    );
    expect(
      parses(
        `${cli}tools: [workspaceOpen]\nrepositories:\n  app:\n    host: github\n    repo: acme/app\n${MERGE("      repositories: [app]\n")}`,
      ),
    ).toContain("delegated merges need pull requests opened ready for review");
    expect(
      parses(
        `${cli}${REPO(false, "\n      max_files: 5\n      max_lines: 50")}${MERGE("      repositories: [app]\n      max_files: 6\n")}`,
      ),
    ).toContain(
      "permissions.delegation.merge.max_files is more than repositories.app.pull_requests.max_files (5)",
    );
    expect(
      parses(
        `${cli}${REPO(false, "\n      max_files: 5\n      max_lines: 50")}${MERGE("      repositories: [app]\n      max_lines: 51\n")}`,
      ),
    ).toContain(
      "permissions.delegation.merge.max_lines is more than repositories.app.pull_requests.max_lines (50)",
    );
  });

  test("a merge with no check to run on its result is refused; one check from either list is enough", () => {
    const bare = `${cli}tools: [workspaceOpen]\nrepositories:\n  app:\n    host: github\n    repo: acme/app\n    pull_requests:\n      draft: false\n`;
    expect(parses(`${bare}${MERGE("      repositories: [app]\n")}`)).toContain(
      "a delegated merge needs at least one check to run on the merge result",
    );
    expect(
      parses(`${bare}${MERGE("      repositories: [app]\n      held_out_checks: []\n")}`),
    ).toContain("a delegated merge needs at least one check to run on the merge result");
    expect(
      parses(
        `${bare}${MERGE("      repositories: [app]\n      held_out_checks: [[bun, test]]\n")}`,
      ),
    ).toBe("");
    expect(parses(`${cli}${REPO(false)}${MERGE("      repositories: [app]\n")}`)).toBe("");
  });

  test("may_change: each thing that is wrong, with its full key path and what to do", () => {
    const M = "permissions.delegation.merge.may_change";
    const withList = (list: string, more = "") =>
      parses(`${cli}${REPO(false)}${MERGE(`      repositories: [app]\n${more}`, list)}`);
    expect(withList('["src/**/*.ts", "docs/**/*.md", CHANGELOG.md]')).toBe("");
    expect(parses(`${cli}${REPO(false)}${BARE_MERGE}`)).toContain(
      `${M} is required: list the files a merge may change, such as "src/**/*.ts". A change to any other file waits for a person.`,
    );
    const isList = `${M} is a list, one line for each kind of file, such as "src/**/*.ts".`;
    const many = Array.from({ length: 65 }, (_, i) => `p${i}/a.ts`);
    const HELD = "      held_out_checks: [[bun, run, src/verify.ts]]\n";
    const BILLING = "      protected_paths: [src/billing]\n";
    const cases: readonly (readonly [list: string, says: string, more?: string])[] = [
      ["src/**/*.ts", isList],
      ["[5]", isList],
      ["[]", `${M} lists at least one entry, such as "src/**/*.ts".`],
      [
        JSON.stringify(many),
        `${M} lists at most 64 entries. Use * for a group of files, such as "docs/**/*.md".`,
      ],
      [JSON.stringify([`${"a".repeat(198)}.ts`]), `${M}: an entry has at most 200 characters.`],
      [
        '["src/**/*.{ts,tsx}"]',
        `${M}: "src/**/*.{ts,tsx}" has braces. Write one line for each, such as "src/**/*.ts" and "src/**/*.tsx".`,
      ],
      [
        '["/src/**/*.ts"]',
        `${M}: "/src/**/*.ts" is not a path inside the repository. Start with a folder's name, such as "src/**/*.ts".`,
      ],
      [
        '["app/[tenant]/page.tsx"]',
        `${M}: "app/[tenant]/page.tsx" has a character a list can't hold. Use letters, digits, spaces and . _ - @ + ( ), and write * for anything else.`,
      ],
      [
        '["src/**.ts"]',
        `${M}: "src/**.ts" uses ** beside other characters. ** stands alone between slashes, such as "src/**/*.ts".`,
      ],
      [
        '["src/**"]',
        `${M}: "src/**" doesn't end in a kind of file. Add one, such as "src/**/*.ts". A file with no ending always waits for a person.`,
      ],
      [
        '["src//a.ts"]',
        `${M}: "src//a.ts" has an empty part, or a part that starts with a space or ends with a space or a dot.`,
      ],
      [
        '["**/*.ts"]',
        `${M}: "**/*.ts" starts with *. Start with a folder's name, such as "src/**/*.ts", or name one file, such as "CHANGELOG.md".`,
      ],
      ['["src/**/*.ts", "src/**/*.ts"]', `${M}: "src/**/*.ts" is listed twice.`],
      [
        '[".github/**/*.yml"]',
        `${M}: ".github/**/*.yml" always waits for a person. Take it off the list.`,
      ],
      [
        '["tests/**/*.ts"]',
        `${M}: "tests/**/*.ts" reads as a test by its name. A change to a test always waits for a person. Take it off the list.`,
      ],
      [
        "[src/verify.ts]",
        `${M}: "src/verify.ts" is named by a held-out check, and a merge never changes what a held-out check names. Take it off the list, or move that check to repositories.<name>.checks.`,
        HELD,
      ],
      [
        '["src/billing/**/*.ts"]',
        `${M}: "src/billing/**/*.ts" is covered by protected_paths, so it would never apply. Take it off one of the two lists.`,
        BILLING,
      ],
    ];
    for (const [list, says, more] of cases) {
      const said = withList(list, more);
      expect([list, said]).toEqual([list, expect.stringContaining(says)]);
      // One thing wrong is said once.
      expect([list, said.split(says).length - 1]).toEqual([list, 1]);
    }
  });

  test("protected_paths: each thing that is wrong, with its full key path", () => {
    const P = "permissions.delegation.merge.protected_paths";
    const withPaths = (paths: string) =>
      parses(
        `${cli}${REPO(false)}${MERGE(`      repositories: [app]\n      protected_paths: ${paths}\n`)}`,
      );
    const cases: readonly (readonly [string, string])[] = [
      [
        '["src/{a,b}"]',
        `${P}: "src/{a,b}" has braces. Write one line for each, such as "src/billing" and "src/payments".`,
      ],
      [
        "[src/billing/]",
        `${P}: "src/billing/" ends in a slash. Leave it off: "src/billing" already covers everything below it.`,
      ],
      ['["**"]', `${P}: "**" covers everything, so nothing would ever merge.`],
      [JSON.stringify(["a".repeat(201)]), `${P}: an entry has at most 200 characters.`],
    ];
    for (const [paths, says] of cases) {
      expect([paths, withPaths(paths)]).toEqual([paths, expect.stringContaining(says)]);
    }
    expect(withPaths('[test, "test/**", src/billing, .github/**]')).toBe("");
  });

  test("a held-out check's plain words refuse no entry with a *", () => {
    for (const argv of [
      "[bun, x, vitest]",
      "[bun, x, q, xx, qq]",
      "[mytool, check]",
      "[make, test]",
    ]) {
      const held = `      repositories: [app]\n      held_out_checks: [${argv}]\n`;
      expect([argv, parses(`${cli}${REPO(false)}${MERGE(held)}`)]).toEqual([argv, ""]);
    }
  });

  const mergeOf = (yaml: string) =>
    (
      permissionsOf(yaml)?.["delegation"] as {
        merge: { mayChange: string[]; protectedPaths: string[] };
      }
    ).merge;

  test("present: the golden, with the list as written and the built-in protected paths first", () => {
    const golden = readFileSync(
      new URL("./__fixtures__/delta-090/delegation-merge.present.ir.json", import.meta.url),
      "utf8",
    );
    const yaml = `${cli}${REPO(false)}${MERGE('      repositories: [app]\n      protected_paths: ["test/**", .github/**]\n      held_out_checks: [[bun, test, test/integration.test.ts]]\n', '["src/**/*.ts", CHANGELOG.md]')}`;
    // Key order included: the golden's own order, compared as text.
    expect(JSON.stringify(permissionsOf(yaml))).toBe(JSON.stringify(JSON.parse(golden)));
    expect(mergeOf(yaml).mayChange).toEqual(["src/**/*.ts", "CHANGELOG.md"]);
    expect(mergeOf(yaml).protectedPaths).toEqual([
      ".github/**",
      ".gitlab/**",
      ".gitlab-ci.yml",
      ".circleci/**",
      ".buildkite/**",
      "**/CODEOWNERS",
      "**/.gitattributes",
      "**/.gitmodules",
      "**/crewhaus.yaml",
      "**/crewhaus.yml",
      "**/.crewhaus/**",
      "skills/**",
      "**/AGENTS.md",
      "**/AGENTS.override.md",
      "**/AGENT.md",
      "**/CLAUDE.md",
      "**/CLAUDE.local.md",
      "**/CODE-COMPANION.md",
      "**/LESSONS.md",
      "**/GEMINI.md",
      "**/SKILL.md",
      "**/.claude/**",
      "**/.cursor/**",
      "**/graders.yaml",
      "**/eval/dataset.jsonl",
      "**/eval/sentinel.jsonl",
      "**/eval/sentinel-baseline/**",
      "test/**",
    ]);
    // An accent typed as two characters is lowered as one.
    const accents = MERGE("      repositories: [app]\n", '["docs/gui\u0301a.md"]');
    expect(mergeOf(`${cli}${REPO(false)}${accents}`).mayChange).toEqual(["docs/gu\u00eda.md"]);
    // Without the member, the ceiling lowers exactly as before.
    expect(
      permissionsOf(`${cli}${REPO(false)}permissions:\n  delegation:\n    max_days: 20\n`)?.[
        "delegation"
      ],
    ).toEqual({
      maxDays: 20,
    });
  });

  test("a merge waits for a person on every file of the harness's own setup", () => {
    const { mayChange, protectedPaths } = mergeOf(
      `${cli}${REPO(false)}${MERGE("      repositories: [app]\n", '["src/**/*.ts", "docs/**/*.md"]')}`,
    );
    const list = { mayChange, protectedPaths, checks: [], heldOutChecks: [] };
    expect(HARNESS_SETUP_PATHS.length).toBeGreaterThan(10);
    for (const glob of HARNESS_SETUP_PATHS) {
      // A file below a folder, at the top and, where the glob says anywhere, deeper.
      const file = glob.replace(/^\*\*\//, "").replace(/\/\*\*$/, "/any/file.md");
      for (const path of glob.startsWith("**/") ? [file, `bots/a/${file}`] : [file]) {
        expect([path, mergeWaits([{ path }], list)?.reason]).toEqual([path, "protected_path"]);
      }
    }
  });

  test("a merge member moves no emitted byte but the spec's own revision", () => {
    const base = `${cli}${REPO(false)}permissions:\n  rules: []\n  delegation:\n    max_days: 20\n`;
    const withMerge = `${cli}${REPO(false)}permissions:\n  rules: []\n  delegation:\n    max_days: 20\n    merge:\n      repositories: [app]\n      may_change: ["src/**/*.ts"]\n      held_out_checks: [[bun, test]]\n`;
    const a = compile(base, opts);
    const b = compile(withMerge, opts);
    const unstamped = (text: string, files: typeof a.files) => {
      const revision = specRevision(text);
      expect(files.some((f) => f.content.includes(`"specHash":"${revision}"`))).toBe(true);
      return files.map((f) => ({ ...f, content: f.content.replaceAll(revision, "") }));
    };
    expect(unstamped(withMerge, b.files)).toEqual(unstamped(base, a.files));
    expect(b.warnings).toEqual(a.warnings);
  }, 20_000); // Compiles a cli spec twice.
});
