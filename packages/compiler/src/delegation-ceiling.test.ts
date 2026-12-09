/**
 * `permissions.delegation` (#514): the delegation ceiling. Absent, the IR carries no
 * `delegation` key and nothing moves; present, it lowers to `{maxDays}` on every shape
 * that has `permissions:`, moves the policy revision, and moves no emitted byte, since
 * no bundle reads it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { policyRevision } from "@crewhaus/ir/policy";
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
const MERGE = (body: string) => `permissions:\n  delegation:\n    merge:\n${body}`;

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
    const ok = `${cli}${REPO(false)}${MERGE('      repositories: [app]\n      method: rebase\n      max_files: 5\n      max_lines: 100\n      protected_paths: ["test/**"]\n      held_out_checks: [[bun, run, "test:integration"]]\n      watch: 12h\n')}`;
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
        "permissions.delegation.merge.protected_paths holds path globs",
      ],
      ['      repositories: [app]\n      protected_paths: ["../x"]\n', "never climbs out"],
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
    ).toContain("at most 32 globs");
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

  test("present: the golden, built-in protected paths first, then each path a check names", () => {
    const golden = readFileSync(
      new URL("./__fixtures__/delta-090/delegation-merge.present.ir.json", import.meta.url),
      "utf8",
    );
    const yaml = `${cli}${REPO(false)}${MERGE('      repositories: [app]\n      protected_paths: ["test/**", .github/**]\n      held_out_checks: [[bun, test, test/integration.test.ts]]\n')}`;
    const permissions = permissionsOf(yaml);
    // Key order included: the golden's own order, compared as text.
    expect(JSON.stringify(permissions)).toBe(JSON.stringify(JSON.parse(golden)));
    const merge = (permissions?.["delegation"] as { merge: { protectedPaths: string[] } }).merge;
    expect(merge.protectedPaths.slice(0, 10)).toEqual([
      ".github/**",
      ".gitlab/**",
      ".gitlab-ci.yml",
      ".circleci/**",
      ".buildkite/**",
      "CODEOWNERS",
      "**/CODEOWNERS",
      ".crewhaus/**",
      "crewhaus.yaml",
      "crewhaus.yml",
    ]);
    // Without the member, the ceiling lowers exactly as before.
    expect(
      permissionsOf(`${cli}${REPO(false)}permissions:\n  delegation:\n    max_days: 20\n`)?.[
        "delegation"
      ],
    ).toEqual({
      maxDays: 20,
    });
  });

  const protectedOf = (yaml: string): readonly string[] =>
    (permissionsOf(yaml)?.["delegation"] as { merge: { protectedPaths: string[] } }).merge
      .protectedPaths;

  test("a directory a held-out check names is protected in whole", () => {
    const paths = protectedOf(
      `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[bun, test, tests/holdout]]\n")}`,
    );
    expect(paths).toContain("tests/holdout");
    expect(paths).toContain("tests/holdout/**");
    // With a held-out check set, the runner configuration is protected too.
    expect(paths).toContain("**/pyproject.toml");
    expect(paths).toContain("Makefile");
  });

  test("binding checks alone protect the files that define how their program runs", () => {
    // The binding runs `bun test test/unit.test.ts`; no held-out check is set.
    const paths = protectedOf(`${cli}${REPO(false)}${MERGE("      repositories: [app]\n")}`);
    expect(paths).toContain("package.json");
    expect(paths).toContain("bunfig.toml");
    expect(paths).toContain("test/unit.test.ts");
    expect(paths).toContain("test/unit.test.ts/**");
    expect(paths).not.toContain("**/pyproject.toml");
  });

  test("a held-out check run by a program Home does not know needs its definition files listed", () => {
    const unknown = parses(
      `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[mytool, check]]\n")}`,
    );
    expect(unknown).toContain("Home cannot tell which files define it");
    expect(unknown).toContain("held_out_checks[0] runs mytool");
    // The built-in paths alone name none of its files.
    expect(
      parses(
        `${cli}${REPO(false)}${MERGE('      repositories: [app]\n      protected_paths: [".github/**"]\n      held_out_checks: [[mytool, check]]\n')}`,
      ),
    ).toContain("Home cannot tell which files define it");
    expect(
      parses(
        `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      protected_paths: [tools/mytool.toml]\n      held_out_checks: [[mytool, check]]\n")}`,
      ),
    ).toBe("");
    const make = `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[make, test]]\n")}`;
    expect(parses(make)).toBe("");
    expect(protectedOf(make)).toContain("Makefile");
  });

  test("every spelling of a held-out check's program and words is protected", () => {
    const python = protectedOf(
      `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[python3.11, -m, pytest]]\n")}`,
    );
    expect(python).toContain("pytest.py");
    expect(python).toContain("pytest/**");
    expect(python).toContain("*.py");
    const filter = protectedOf(
      `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[bun, test, tests/holdout/]]\n")}`,
    );
    expect(filter).toContain("tests/holdout/**");
    expect(filter).toContain("**/*tests/holdout*/**");
    // A program named without a path is looked up on the search path: Home cannot tell it.
    expect(
      parses(
        `${cli}${REPO(false)}${MERGE("      repositories: [app]\n      held_out_checks: [[holdout.sh]]\n")}`,
      ),
    ).toContain("Home cannot tell which files define it");
  });

  test("a merge member moves no emitted byte", () => {
    const base = `${cli}${REPO(false)}permissions:\n  rules: []\n  delegation:\n    max_days: 20\n`;
    const withMerge = `${cli}${REPO(false)}permissions:\n  rules: []\n  delegation:\n    max_days: 20\n    merge:\n      repositories: [app]\n      held_out_checks: [[bun, test]]\n`;
    const a = compile(base, opts);
    const b = compile(withMerge, opts);
    expect(b.files).toEqual(a.files);
    expect(b.warnings).toEqual(a.warnings);
  }, 20_000); // Compiles a cli spec twice.
});
