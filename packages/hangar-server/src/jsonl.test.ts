/**
 * A line Home adds to one of a harness's logs: added to a regular file, or answered as a
 * conflict that names the file; every other failure is the caller's to see.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "./http";
import { appendJsonLine, makeLogFolder, openRefusal, requireAppendable } from "./jsonl";

const dirs: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hangar-jsonl-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What `run` throws. */
function thrown(run: () => void): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("nothing was thrown");
}

describe("appendJsonLine", () => {
  test("only what the open says is called a refusal: a write that fails may have added a part", () => {
    const failed = (syscall: string, code: string) =>
      openRefusal(Object.assign(new Error(code), { syscall, code }));
    expect(failed("open", "EACCES")).toBe("can't be opened for writing (EACCES)");
    expect(failed("mkdir", "ENOTDIR")).toBe("has no folder, and none can be made (ENOTDIR)");
    expect(failed("write", "ENOSPC")).toBeUndefined();
    expect(openRefusal(new Error("something else"))).toBeUndefined();
  });

  test("a line is added at the end, and a file it creates is the owner's alone", () => {
    const path = join(tempDir(), "log.jsonl");
    appendJsonLine(path, { n: 1 });
    appendJsonLine(path, { n: 2 });
    expect(readFileSync(path, "utf8")).toBe('{"n":1}\n{"n":2}\n');
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a folder that can't be made is a conflict that names the file", () => {
    const dir = tempDir();
    makeLogFolder(join(dir, "logs", "log.jsonl"), 0o700);
    appendJsonLine(join(dir, "logs", "log.jsonl"), { n: 1 });
    if (process.platform !== "win32") expect(statSync(join(dir, "logs")).mode & 0o777).toBe(0o700);
    writeFileSync(join(dir, "taken"), "x");
    const refused = thrown(() => makeLogFolder(join(dir, "taken", "log.jsonl")));
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(409);
    expect((refused as HttpError).message).toMatch(
      /^log\.jsonl has no folder, and none can be made/,
    );
    expect((refused as HttpError).message).not.toContain(dir);
  });

  test("anything but a regular file is a conflict that names the file", () => {
    const path = join(tempDir(), "log.jsonl");
    mkdirSync(path);
    const err = thrown(() => appendJsonLine(path, { n: 1 }));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      status: 409,
      message: "log.jsonl is not a regular file, so nothing was added to it",
    });
  });

  test("a folder that is not there is not said to be a file of the wrong kind", () => {
    const err = thrown(() => appendJsonLine(join(tempDir(), "gone", "log.jsonl"), { n: 1 }));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({
      status: 409,
      message: "log.jsonl can't be opened for writing (ENOENT), so nothing was added to it",
    });
  });

  // Root may write to every file.
  test.skipIf(process.getuid?.() === 0)(
    "a file Home may not write to is a conflict that names the file, asked first or not",
    () => {
      const path = join(tempDir(), "log.jsonl");
      writeFileSync(path, '{"n":0}\n', { mode: 0o400 });
      chmodSync(path, 0o400);
      for (const add of [() => appendJsonLine(path, { n: 1 }), () => requireAppendable(path)]) {
        const err = thrown(add);
        expect(err).toBeInstanceOf(HttpError);
        expect(err).toMatchObject({ status: 409 });
        expect((err as Error).message).toMatch(
          /^log\.jsonl can't be opened for writing \(E(ACCES|PERM)\), so nothing was added to it$/,
        );
      }
      chmodSync(path, 0o600);
      expect(readFileSync(path, "utf8")).toBe('{"n":0}\n');
    },
  );

  test("what a file held before is kept", () => {
    const path = join(tempDir(), "log.jsonl");
    writeFileSync(path, '{"n":0}\n');
    appendJsonLine(path, { n: 1 });
    expect(readFileSync(path, "utf8")).toBe('{"n":0}\n{"n":1}\n');
  });
});
