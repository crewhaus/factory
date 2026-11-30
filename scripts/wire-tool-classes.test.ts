/**
 * `scripts/wire-tool-package.ts --classes` (#517): sets `actionClass` only on rows the
 * manifest's package already owns, is idempotent, and with `--check` writes nothing. Run
 * here with `--check` only, so the repository is never edited.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "wire-classes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function check(manifest: unknown): { readonly code: number; readonly out: string } {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(manifest));
  const run = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "wire-tool-package.ts"), file, "--classes", "--check"],
    { stdout: "pipe", stderr: "pipe", cwd: join(import.meta.dir, "..") },
  );
  return { code: run.exitCode, out: `${run.stdout.toString()}${run.stderr.toString()}` };
}

describe("--classes", () => {
  test("a class already on the package's own row changes nothing", () => {
    const answer = check({
      package: "tool-deploy",
      tools: [{ key: "deployRollback", actionClass: "ship" }],
    });
    expect(answer.code).toBe(0);
    expect(answer.out).toContain("0 file(s) would change");
  }, 20_000); // spawns bun

  test("a new class on the package's own row would change the builtin table only", () => {
    const answer = check({
      package: "tool-deploy",
      tools: [{ key: "deployRollback", actionClass: "govern" }],
    });
    // `--check` exits non-zero when something would change, as CI wants.
    expect(answer.code).toBe(1);
    expect(answer.out).toContain("packages/tool-categories/src/builtins.ts");
    expect(answer.out).toContain("1 file(s) would change");
  }, 20_000);

  test("a row written on one line takes a class too", () => {
    // `specUpgrade` is a one-line row: `{ package: …, export: …, name: "SpecUpgrade" }`.
    const answer = check({
      package: "tool-specops",
      tools: [{ key: "specUpgrade", actionClass: "govern" }],
    });
    expect(answer.out).not.toContain("no name to anchor on");
    expect(answer.out).toContain("1 file(s) would change");
  }, 20_000);

  test("another package's row, a key with no row, and a class outside the five are refused", () => {
    expect(
      check({ package: "tool-deploy", tools: [{ key: "releaseCreate", actionClass: "ship" }] }).out,
    ).toContain("already registered by @crewhaus/tool-codehost");
    expect(
      check({ package: "tool-deploy", tools: [{ key: "noSuchTool", actionClass: "ship" }] }).out,
    ).toContain("has no row in the builtin table");
    expect(
      check({ package: "tool-deploy", tools: [{ key: "deployRollback", actionClass: "all" }] }).out,
    ).toContain("names no action class");
  }, 30_000);
});
