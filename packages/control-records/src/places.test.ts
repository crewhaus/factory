/** A file is named by its place in its root, on every system and by whichever path the root is known. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionsLedger, lockProblem, namedFromInside } from "./index";
import { cutRoot } from "./places";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("places", () => {
  test("a Windows path is written the same way, plain or quoted, and one outside stays as it is", () => {
    const root = "C:\\Users\\me\\my harness";
    const file = `${root}\\dist\\a b\\daemon.ts`;
    const other = "D:\\x\\y.ts";
    for (const [text, named] of [
      [`${file} is a directory`, "dist/a b/daemon.ts is a directory"],
      [`open '${file}': EBUSY`, "open 'dist/a b/daemon.ts': EBUSY"],
      [`${JSON.stringify(file)} is too large`, '"dist/a b/daemon.ts" is too large'],
      [`rename '${file}' -> '${other}'`, `rename 'dist/a b/daemon.ts' -> '${other}'`],
      [`${other} or ${file}`, `${other} or dist/a b/daemon.ts`],
      [`${root}-old\\x and ${root}`, `${root}-old\\x and ${root}`],
    ] as const) {
      expect(cutRoot(root, text, "\\")).toBe(named);
    }
    // Elsewhere `\\` is a character of a name like any other.
    expect(cutRoot("/h", "/h/a\\b", "/")).toBe("a\\b");
  });

  test.skipIf(process.platform === "win32")("a lock and a file, by either name of a root", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "named-")));
    const link = `${dir}-link`;
    roots.push(dir, link);
    symlinkSync(dir, link);
    const ledger = decisionsLedger(link);
    for (const root of [dir, link]) {
      const held = new Error(`open '${join(root, ledger.lock)}'`);
      expect(lockProblem(ledger, held)).toBe(`open '${ledger.lock}'`);
    }
    expect(namedFromInside(link, `${dir}/a ${link}/b ${dir}-other/c`)).toBe(`a b ${dir}-other/c`);
  });
});
