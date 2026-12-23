import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { removeTempDirs, tempDir } from "../test-helpers";
import { sameFolder } from "./same-folder";

afterEach(removeTempDirs);

describe("sameFolder", () => {
  test("a path is itself whatever is there: a folder, nothing, or one nobody may open", () => {
    const root = tempDir();
    const dir = join(root, "steward");
    mkdirSync(dir);
    expect(sameFolder(dir, join(root, "other", "..", "steward", "."))).toBe(true);
    chmodSync(dir, 0o000);
    try {
      expect(sameFolder(dir, dir)).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
    }
    rmSync(dir, { recursive: true });
    expect(sameFolder(dir, dir)).toBe(true);
    expect(sameFolder(dir, join(root, "other"))).toBe(false);
  });

  test("two paths are one folder when they lead to the same place", () => {
    const root = tempDir();
    mkdirSync(join(root, "one"));
    mkdirSync(join(root, "two"));
    symlinkSync(join(root, "one"), join(root, "link"));
    expect(sameFolder(join(root, "one"), join(root, "link"))).toBe(true);
    expect(sameFolder(join(root, "one"), join(root, "two"))).toBe(false);
  });
});
