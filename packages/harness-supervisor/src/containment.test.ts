/**
 * Realpath containment: shape checks stop `../`, the realpath check stops a
 * symlink planted inside the tree from walking a read out of it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cutRoot,
  isSafePathSegment,
  namedFromInside,
  resolveContained,
  resolveInside,
} from "./containment";

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop() as string, { recursive: true, force: true });
});

/** `<tmp>/root` with `sub/ok.txt` in it, and `<tmp>/outside.txt` beside it. */
function layout(): { workspace: string; root: string; outside: string } {
  const workspace = mkdtempSync(join(tmpdir(), "containment-"));
  scratch.push(workspace);
  const root = join(workspace, "root");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "ok.txt"), "fine");
  const outside = join(workspace, "outside.txt");
  writeFileSync(outside, "OUTSIDE");
  return { workspace, root, outside };
}

describe("isSafePathSegment", () => {
  test("rejects separators, dots, NUL, the empty string and overlong names", () => {
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b", "..\\..", "x".repeat(513)]) {
      expect(`${JSON.stringify(bad.slice(0, 12))}:${isSafePathSegment(bad)}`).toBe(
        `${JSON.stringify(bad.slice(0, 12))}:false`,
      );
    }
  });

  test("accepts one plain name, dots inside it included", () => {
    for (const ok of [
      "sess_0123456789abcdef",
      "run_00000000000000a1.log",
      "...",
      "x".repeat(512),
    ]) {
      expect(isSafePathSegment(ok)).toBe(true);
    }
  });
});

describe("resolveInside", () => {
  test("allows an in-tree read, and a file that does not exist yet", () => {
    const { root } = layout();
    expect(resolveInside(root, ["sub", "ok.txt"])).toBe(join(root, "sub", "ok.txt"));
    expect(resolveInside(root, ["sub", "new.txt"])).toBe(join(root, "sub", "new.txt"));
    expect(resolveInside(root, ["not", "yet", "there.txt"])).toBe(
      join(root, "not", "yet", "there.txt"),
    );
  });

  test("refuses traversal, a separator inside a segment, and NUL", () => {
    const { root } = layout();
    expect(resolveInside(root, ["..", "outside.txt"])).toBeUndefined();
    expect(resolveInside(root, ["sub", "..", "..", "outside.txt"])).toBeUndefined();
    expect(resolveInside(root, ["sub/../../outside.txt"])).toBeUndefined();
    expect(resolveInside(root, ["a\0b"])).toBeUndefined();
  });

  test("refuses everything under a root that does not exist", () => {
    const { workspace } = layout();
    expect(resolveInside(join(workspace, "missing"), ["file.txt"])).toBeUndefined();
  });
});

describe("resolveContained", () => {
  test("takes a candidate relative to the root, or absolute", () => {
    const { root, outside } = layout();
    expect(resolveContained(root, "sub/ok.txt")).toBe(join(root, "sub", "ok.txt"));
    expect(resolveContained(root, join(root, "sub", "ok.txt"))).toBe(join(root, "sub", "ok.txt"));
    expect(resolveContained(root, outside)).toBeUndefined();
  });

  test("a sibling whose name starts with the root's is outside it", () => {
    const { workspace, root } = layout();
    const sibling = `${root}-evil`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, "file.txt"), "SIBLING");
    expect(resolveContained(root, join(sibling, "file.txt"))).toBeUndefined();
    expect(resolveContained(root, root)).toBe(root);
    expect(resolveContained(workspace, join(sibling, "file.txt"))).toBe(join(sibling, "file.txt"));
  });
});

describe("namedFromInside", () => {
  test("names each file of the root by its path inside it, and leaves the rest", () => {
    const { root, outside } = layout();
    const file = join(root, "sub", "ok.txt");
    expect(namedFromInside(root, `${file} is a directory, open '${file}'`)).toBe(
      "sub/ok.txt is a directory, open 'sub/ok.txt'",
    );
    // Neither the root itself, nor a file outside it, nor one whose name only starts the same.
    for (const text of [`in ${root}`, `${outside} is missing`, `${root}-old/x`, "plain"]) {
      expect(namedFromInside(root, text)).toBe(text);
    }
    expect(namedFromInside(`${root}/`, file)).toBe("sub/ok.txt");
  });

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

  test.skipIf(process.platform === "win32")("by either name of a root behind a link", () => {
    const { workspace, root } = layout();
    // The real name ends in the link's: neither may be cut out of the other.
    const inner = join(realpathSync(workspace), "real", root);
    mkdirSync(join(inner, ".."), { recursive: true });
    renameSync(root, inner);
    symlinkSync(inner, root);
    expect(namedFromInside(root, `${join(inner, "a")} ${join(root, "b")}`)).toBe("a b");
  });
});

// Symlinks need privileges Windows runners do not grant by default.
describe.skipIf(process.platform === "win32")("symlinks", () => {
  test("a file or directory symlink that escapes the root does not resolve", () => {
    const { workspace, root, outside } = layout();
    symlinkSync(outside, join(root, "sub", "sneaky.txt"));
    expect(resolveInside(root, ["sub", "sneaky.txt"])).toBeUndefined();
    symlinkSync(workspace, join(root, "sub", "updir"));
    expect(resolveInside(root, ["sub", "updir", "outside.txt"])).toBeUndefined();
    // …including for a file that does not exist yet beneath it.
    expect(resolveInside(root, ["sub", "updir", "created-later.txt"])).toBeUndefined();
  });

  test("a symlink that stays inside the root resolves", () => {
    const { root } = layout();
    symlinkSync(join(root, "sub"), join(root, "alias"));
    expect(resolveInside(root, ["alias", "ok.txt"])).toBe(join(root, "alias", "ok.txt"));
  });
  test.skipIf(process.platform === "win32")(
    "a link to nothing is never a name that is free to create",
    () => {
      const { workspace, root } = layout();
      const outsideTarget = join(workspace, "created-outside.txt");
      symlinkSync(outsideTarget, join(root, "x"));
      expect(resolveContained(root, "x")).toBeUndefined();
      expect(resolveInside(root, ["x"])).toBeUndefined();
      // A link to nothing inside the root does not resolve either.
      symlinkSync(join(root, "sub", "missing.txt"), join(root, "y"));
      expect(resolveContained(root, "y")).toBeUndefined();
      // A name with nothing at it, under a real directory, is still free to create.
      expect(resolveContained(root, "sub/new.txt")).toBe(join(root, "sub", "new.txt"));
    },
  );
});
