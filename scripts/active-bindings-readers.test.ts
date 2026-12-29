/**
 * Whose repository bindings Home, the API and the CLI act on: the active build's. No source of
 * theirs, and none of the project package they call, names the reader that asks for less, and
 * `@crewhaus/tool-work/workspace` does not hand it out. The project package reads no bindings
 * itself: whoever calls it says whose they are.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HEADS = ["packages/control-service/src", "packages/hangar-server/src", "apps/cli/src"];
const PLAIN = /\breadBindings\b/;
const ACTIVE = /\b(?:readActiveBindings|activeBindingsIfReadable|activeBindingsOrProblem)\b/;

const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");

/** Every source file below a folder that ships: no test, and no test set-up. */
function sourcesIn(dir: string): readonly string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.endsWith(".ts") && !/(\.test\.ts|(^|\/)__test__\/)/.test(name))
    .map((name) => `${dir}/${name}`);
}

describe("whose repository bindings are acted on", () => {
  test("no source of Home, the API or the CLI names the plain reader", () => {
    for (const dir of HEADS) {
      const sources = sourcesIn(dir);
      expect([dir, sources.length > 20]).toEqual([dir, true]);
      const naming = (word: RegExp) => sources.filter((file) => word.test(read(file)));
      expect([dir, naming(PLAIN)]).toEqual([dir, []]);
      // The files are read: each place does name the other one.
      expect([dir, naming(ACTIVE).length > 0]).toEqual([dir, true]);
    }
  });

  test("the package's entry hands out the active build's reader alone", () => {
    const entry = read("packages/tool-work/src/workspace/index.ts");
    expect(entry).toMatch(ACTIVE);
    expect(entry).not.toMatch(PLAIN);
  });

  test("the project package and the pull request tracker are told whose bindings to use", () => {
    const sources = sourcesIn("packages/tool-project/src");
    expect(sources.length).toBeGreaterThan(10);
    expect(sources.filter((file) => PLAIN.test(read(file)) || ACTIVE.test(read(file)))).toEqual([]);
    expect(read("packages/tool-project/src/repo-discovery/discover.ts")).toContain(
      "readonly build: BindingsFile | { readonly problem: string } | undefined;",
    );
    const tracker = read("packages/tool-work/src/workspace/outcomes.ts");
    expect(tracker).not.toMatch(PLAIN);
    expect(tracker).toContain("readonly bindings: BindingsFile | undefined;");
  });
});
