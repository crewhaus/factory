/**
 * Clearing the bindings a harness's last boot wrote: removed when there, nothing when not,
 * and a link in their place is removed as a link, never followed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WORKSPACE_BINDINGS_FILE, clearWorkspaceBindings } from "./workspace-bindings";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function harness(): string {
  const dir = mkdtempSync(join(tmpdir(), "bindings-clear-"));
  made.push(dir);
  mkdirSync(join(dir, dirname(WORKSPACE_BINDINGS_FILE)), { recursive: true });
  return dir;
}

describe("clearing the running build's bindings", () => {
  test("removed when there, and nothing to remove the second time", () => {
    const dir = harness();
    writeFileSync(join(dir, WORKSPACE_BINDINGS_FILE), '{"v":1,"repositories":[]}\n');
    expect(clearWorkspaceBindings(dir)).toEqual({ ok: true, removed: true });
    expect(existsSync(join(dir, WORKSPACE_BINDINGS_FILE))).toBe(false);
    expect(clearWorkspaceBindings(dir)).toEqual({ ok: true, removed: false });
  });

  test("nothing to remove where a folder on the way is missing, or is a file", () => {
    const dir = harness();
    const work = join(dir, dirname(WORKSPACE_BINDINGS_FILE));
    rmSync(work, { recursive: true });
    expect(clearWorkspaceBindings(dir)).toEqual({ ok: true, removed: false });
    writeFileSync(work, "");
    expect(clearWorkspaceBindings(dir)).toEqual({ ok: true, removed: false });
    expect(clearWorkspaceBindings(join(dir, "gone"))).toEqual({ ok: true, removed: false });
  });

  // Root opens every folder, and Windows has no such modes.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "while a folder on the way is closed they are not cleared, and the answer says so",
    () => {
      for (const at of [
        dirname(WORKSPACE_BINDINGS_FILE),
        ".crewhaus/run/control",
        ".crewhaus",
        ".",
      ]) {
        for (const mode of [0o000, 0o600]) {
          const dir = harness();
          const file = join(dir, WORKSPACE_BINDINGS_FILE);
          writeFileSync(file, "{}\n");
          chmodSync(join(dir, at), mode);
          const answer = clearWorkspaceBindings(dir);
          chmodSync(join(dir, at), 0o700);
          expect([at, mode, answer.ok, existsSync(file)]).toEqual([at, mode, false, true]);
          expect(clearWorkspaceBindings(dir)).toEqual({ ok: true, removed: true });
        }
      }
    },
  );

  test("a link in their place is never followed: what it points at stays", () => {
    const dir = harness();
    const outside = join(mkdtempSync(join(tmpdir(), "bindings-outside-")), "kept.json");
    made.push(dirname(outside));
    writeFileSync(outside, "{}\n");
    symlinkSync(outside, join(dir, WORKSPACE_BINDINGS_FILE));
    clearWorkspaceBindings(dir);
    expect(existsSync(outside)).toBe(true);
  });
});
