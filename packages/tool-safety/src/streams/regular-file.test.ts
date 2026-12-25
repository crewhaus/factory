/**
 * One open, without waiting; the kind, the size and the bytes all from that descriptor.
 * The hooks act at the two moments a file can change under a read, and before a write opens.
 * The named-pipe cases run in a child with a deadline: a call that waited is killed there and
 * fails its test.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  constants,
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINE_MAX_BYTES,
  type RegularFileRead,
  type WriteRegularOptions,
  _setRegularFileHooksForTest,
  appendRegularFile,
  openRegularForAppend,
  readLines,
  readRegularFile,
  readRegularHead,
  readRegularTail,
  readRegularText,
  replaceFile,
  writeRegularFile,
} from "./regular-file";

const roots: string[] = [];
afterEach(() => {
  _setRegularFileHooksForTest({});
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "regular-file-"));
  roots.push(dir);
  return dir;
}

function put(text: string): string {
  const path = join(tempDir(), "f");
  writeFileSync(path, text);
  return path;
}

const why = (read: RegularFileRead): string =>
  read.kind === "unreadable" ? read.why : read.kind === "read" ? read.text : "absent";

const codeOf = (read: () => unknown): unknown => {
  try {
    read();
    return "answered";
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
};

describe("readRegularFile", () => {
  test("up to exactly the cap, and why otherwise", () => {
    const path = put("12345");
    expect(why(readRegularFile(path, 5))).toBe("12345");
    expect(readRegularFile(path, 4)).toEqual({ kind: "unreadable", why: "too-large", size: 5 });
    expect(why(readRegularFile(`${path}-none`, 5))).toBe("absent");
    expect(why(readRegularFile(join(path, "below"), 5))).toBe("absent");
    expect(why(readRegularFile(put(""), 5))).toBe("");
  });

  test("a file that grows while it is read is read whole, or refused past the cap", () => {
    const path = put("one\n");
    _setRegularFileHooksForTest({ beforeRead: () => appendFileSync(path, "two\n") });
    expect(why(readRegularFile(path, 100))).toBe("one\ntwo\n");
    expect(readRegularFile(path, 10)).toMatchObject({ why: "too-large", size: 12 });
  });

  test("a file that shrinks while it is read answers what is left", () => {
    const path = put("one\ntwo\n");
    _setRegularFileHooksForTest({ beforeRead: () => truncateSync(path, 4) });
    expect(why(readRegularFile(path, 100))).toBe("one\n");
  });

  test("a file larger than its first buffer is read whole", () => {
    const path = put("x");
    _setRegularFileHooksForTest({ beforeRead: () => writeFileSync(path, "y".repeat(300_000)) });
    expect(why(readRegularFile(path, 300_000))).toBe("y".repeat(300_000));
    _setRegularFileHooksForTest({});
    expect(why(readRegularFile(path, 299_999))).toBe("too-large");
  });

  test.skipIf(!existsSync("/proc/self/environ"))(
    "a file whose reported size is 0 is read to its end",
    () => {
      const read = readRegularFile("/proc/self/environ", 4 * 1024 * 1024);
      expect(read.kind === "read" && read.bytes.length > 0).toBe(true);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link is followed unless a caller says not to",
    () => {
      const path = put("x");
      symlinkSync(path, `${path}-link`);
      expect(why(readRegularFile(`${path}-link`, 5))).toBe("x");
      expect(why(readRegularFile(`${path}-link`, 5, { followLinks: false }))).toBe("error");
    },
  );

  test("where an open can't refuse a link, the name is looked at first and answers the same", () => {
    const path = put("x");
    const target = join(tempDir(), "target");
    mkdirSync(target);
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(target, `${path}-dir`, "junction");
    _setRegularFileHooksForTest({ noFollowFlag: 0 });
    const refused = readRegularFile(`${path}-dir`, 5, { followLinks: false });
    expect(why(refused)).toBe("error");
    expect((refused as { error?: { code?: string } }).error?.code).toBe("ELOOP");
    expect(why(readRegularFile(path, 5, { followLinks: false }))).toBe("x");
    expect(why(readRegularFile(`${path}-none`, 5, { followLinks: false }))).toBe("absent");
    if (process.platform === "win32") return;
    symlinkSync(path, `${path}-link`);
    expect(why(readRegularFile(`${path}-link`, 5, { followLinks: false }))).toBe("error");
    expect(why(readRegularFile(`${path}-link`, 5))).toBe("x");
    symlinkSync(`${path}-none`, `${path}-dangling`);
    expect(why(readRegularFile(`${path}-dangling`, 5, { followLinks: false }))).toBe("error");
  });

  test.skipIf(process.platform === "win32")(
    "a path too long for the system is not called absent, at exactly the first such length too",
    () => {
      const limit = process.platform === "darwin" ? 1024 : 4096;
      // The real folder: a link on the way would add its own bytes to the path.
      const dir = realpathSync(tempDir());
      const pathOf = (bytes: number): string => {
        let path = dir;
        while (bytes - path.length > 200) path += `/${"d".repeat(99)}`;
        return `${path}/${"f".repeat(bytes - path.length - 1)}`;
      };
      expect(pathOf(limit).length).toBe(limit);
      for (const bytes of [limit, limit + 1]) {
        const read = readRegularFile(pathOf(bytes), 5) as { error?: { code?: string } };
        expect(read).toMatchObject({ kind: "unreadable", why: "error" });
        expect(read.error?.code).toBe("ENAMETOOLONG");
      }
      expect(why(readRegularFile(pathOf(limit - 1), 5))).toBe("absent");
    },
  );

  test.skipIf(process.platform === "win32")(
    "a file swapped for a folder right before the open is not read",
    () => {
      const path = put("x");
      _setRegularFileHooksForTest({
        beforeOpen: () => {
          renameSync(path, `${path}-moved`);
          mkdirSync(path);
        },
      });
      expect(why(readRegularFile(path, 5))).toBe("directory");
    },
  );
});

test("readRegularHead and readRegularTail say what was left out", () => {
  const path = put("one\ntwo\nthree\n");
  expect(readRegularHead(path, 14)).toEqual({ text: "one\ntwo\nthree\n", truncated: false });
  expect(readRegularHead(path, 5)).toEqual({ text: "one\nt", truncated: true });
  expect(readRegularTail(path, 14)).toEqual({ text: "one\ntwo\nthree\n", truncated: false });
  expect(readRegularTail(path, 8)).toEqual({ text: "three\n", truncated: true });
  expect(readRegularHead(`${path}-none`, 5)).toBeUndefined();
  expect(readRegularTail(`${path}-none`, 5)).toBeUndefined();
});

test("readRegularText throws the filesystem's own error, or one that says why", () => {
  const path = put("text");
  expect(readRegularText(path, 4)).toBe("text");
  expect(codeOf(() => readRegularText(`${path}-none`, 4))).toBe("ENOENT");
  expect(codeOf(() => readRegularText(path, 3))).toBe("EFBIG");
  if (process.platform !== "win32") {
    expect(codeOf(() => readRegularText(tempDir(), 4))).toBe("EISDIR");
  }
});

/** The two calls that write into a file where it lies, with what each leaves of `"old"`. */
describe("readLines", () => {
  const CHUNK = 64 * 1024;

  async function linesOf(path: string, maxLineBytes?: number): Promise<string[]> {
    const fd = openSync(path, "r");
    try {
      const lines: string[] = [];
      for await (const line of readLines(fd, "the log", maxLineBytes)) lines.push(line);
      return lines;
    } finally {
      closeSync(fd);
    }
  }

  test("without the end of each line; what follows the last one is a line too", async () => {
    expect(await linesOf(put(""))).toEqual([]);
    expect(await linesOf(put("\n"))).toEqual([""]);
    expect(await linesOf(put("one\n\ntwo\r\nthree"))).toEqual(["one", "", "two", "three"]);
    // Only a line break ends a line, and only the one `\r` before it goes with it.
    expect(await linesOf(put("a\rb\r\r\nc\u2028d\r"))).toEqual(["a\rb\r", "c\u2028d\r"]);
  });

  test("wherever a piece of the file ends", async () => {
    for (const between of ["\n", "\r\n", "é\n", "😀\r\n", "\n\n", "😀"]) {
      for (let short = 0; short <= 6; short++) {
        const text = `${"a".repeat(CHUNK - short)}${between}${"b".repeat(CHUNK)}\nc`;
        expect((await linesOf(put(text))).join("|")).toBe(text.split(/\r?\n/).join("|"));
      }
    }
  });

  test("a line of up to the limit; a longer one ends the walk, however long it is", async () => {
    const codeAfter = async (path: string, limit?: number): Promise<unknown> =>
      linesOf(path, limit).then(
        (lines) => lines.length,
        (err: unknown) => err,
      );
    for (const limit of [5, CHUNK, 2 * CHUNK + 5]) {
      const full = "é".repeat(limit).slice(0, Math.floor(limit / 2)) + "a".repeat(limit % 2);
      expect(Buffer.byteLength(full)).toBe(limit);
      expect(await codeAfter(put(`x\n${full}\n${full}`), limit)).toBe(3);
      for (const text of [`x\n${full}b\nc`, `x\n${full}b`]) {
        expect(await codeAfter(put(text), limit)).toMatchObject({
          name: "RegularFileError",
          code: "EFBIG",
          message: `the log has a line of more than ${limit} bytes`,
        });
      }
    }
    // The limit without one of the caller's own.
    const past = put("one\n");
    truncateSync(past, "one\n".length + LINE_MAX_BYTES + 1);
    expect(await codeAfter(past)).toMatchObject({ code: "EFBIG" });
  }, 20_000); // reads a line of the largest size

  test("a line past the limit takes no more of the file than the limit; a long one takes few pieces", async () => {
    const path = put("one\n");
    truncateSync(path, LINE_MAX_BYTES);
    const piecesFor = async (limit: number): Promise<number> => {
      let pieces = 0;
      _setRegularFileHooksForTest({
        beforeRead: () => {
          pieces += 1;
        },
      });
      await linesOf(path, limit).catch(() => undefined);
      return pieces;
    };
    expect(await piecesFor(CHUNK)).toBeLessThanOrEqual(3);
    // Each piece is one more wait for a turn: 64 of 1 MiB, and the smaller ones before them.
    const whole = await piecesFor(LINE_MAX_BYTES);
    expect(whole).toBeGreaterThanOrEqual(64);
    expect(whole).toBeLessThanOrEqual(72);
  }, 20_000); // reads a line of the largest size

  test("other work gets its turn, and the file is the caller's to close", async () => {
    const path = put(`${"a".repeat(99)}\n`.repeat(20_000));
    const fd = openSync(path, "r");
    let turns = 0;
    const timer = setInterval(() => {
      turns += 1;
    }, 0);
    try {
      let count = 0;
      for await (const line of readLines(fd, path)) count += line.length === 99 ? 1 : 0;
      expect(count).toBe(20_000);
      expect(turns).toBeGreaterThan(0);
      for await (const line of readLines(fd, path)) {
        expect(line.length).toBe(99);
        break;
      }
    } finally {
      clearInterval(timer);
      closeSync(fd);
    }
    // A read that fails is no end of the file.
    await expect(readLines(fd, path).next()).rejects.toMatchObject({ code: "EBADF" });
  });
});

const IN_PLACE: ReadonlyArray<
  [string, (path: string, data: string, options?: WriteRegularOptions) => void, string]
> = [
  ["appendRegularFile", appendRegularFile, "oldnew"],
  ["writeRegularFile", writeRegularFile, "new"],
];

describe.each(IN_PLACE)("%s", (_name, write, left) => {
  test("into a file that is there, and into a new one", () => {
    const path = put("old");
    write(path, "new");
    expect(readFileSync(path, "utf8")).toBe(left);
    const longer = put("old, and longer");
    write(longer, "new");
    expect(readFileSync(longer, "utf8")).toBe(left.replace("old", "old, and longer"));
    write(`${path}-made`, "é\n");
    expect(readFileSync(`${path}-made`, "utf8")).toBe("é\n");
  });

  test.skipIf(process.platform === "win32")(
    "a new file has the mode asked for, and one that is there keeps its own",
    () => {
      const path = put("old");
      chmodSync(path, 0o640);
      write(path, "new", { mode: 0o600 });
      expect(statSync(path).mode & 0o777).toBe(0o640);
      write(`${path}-made`, "new", { mode: 0o600 });
      expect(statSync(`${path}-made`).mode & 0o777).toBe(0o600);
    },
  );

  test("throws the filesystem's own error, or one that says why", () => {
    const path = put("old");
    // Windows has one answer for a folder that is not there and a file in its place.
    const below = process.platform === "win32" ? "ENOENT" : "ENOTDIR";
    expect(codeOf(() => write(join(path, "below"), "new"))).toBe(below);
    expect(codeOf(() => write(join(`${path}-none`, "below"), "new"))).toBe("ENOENT");
  });

  test("a directory is called one, also where it opens for writing", () => {
    const dir = tempDir();
    // For reading only: a directory opens, as it does for writing on Windows.
    for (const writeFlags of [undefined, constants.O_RDONLY]) {
      _setRegularFileHooksForTest({ writeFlags });
      expect(() => write(dir, "new")).toThrow(`${dir} is a directory`);
      expect(codeOf(() => write(dir, "new"))).toBe("EISDIR");
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "goes through a link unless a caller says not to",
    () => {
      const path = put("old");
      symlinkSync(path, `${path}-link`);
      for (const noFollowFlag of [undefined, 0]) {
        _setRegularFileHooksForTest({ noFollowFlag });
        const refused = () => write(`${path}-link`, "new", { followLinks: false });
        expect(codeOf(refused)).toBe("ELOOP");
        expect(readFileSync(path, "utf8")).toBe("old");
      }
      _setRegularFileHooksForTest({});
      write(`${path}-link`, "new");
      expect(readFileSync(path, "utf8")).toBe(left);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a file swapped for a folder right before the open is not written",
    () => {
      const path = put("old");
      _setRegularFileHooksForTest({
        beforeOpen: () => {
          renameSync(path, `${path}-moved`);
          mkdirSync(path);
        },
      });
      expect(codeOf(() => write(path, "new"))).toBe("EISDIR");
      expect(readFileSync(`${path}-moved`, "utf8")).toBe("old");
    },
  );
});

test("an append of any size goes right after what is there", () => {
  const path = put("one\n");
  // Past 2 MiB the runtime itself leaves a gap on Linux.
  const added = `${"é".repeat(1.5 * 1024 * 1024)}\n`;
  appendRegularFile(path, added);
  appendRegularFile(path, "two\n");
  expect(readFileSync(path, "utf8") === `one\n${added}two\n`).toBe(true);
});

test("what is written to an append descriptor goes after what others added since", () => {
  const path = put("one\n");
  const fd = openRegularForAppend(path);
  try {
    writeSync(fd, "two\n");
    appendRegularFile(path, "three\n");
    writeSync(fd, "four\n");
  } finally {
    closeSync(fd);
  }
  expect(readFileSync(path, "utf8")).toBe("one\ntwo\nthree\nfour\n");
});

describe("replaceFile", () => {
  test("puts the new text there and leaves nothing beside it", () => {
    const dir = tempDir();
    const path = join(dir, "f");
    replaceFile(path, "one, and longer\n");
    replaceFile(path, "two\n");
    expect(readFileSync(path, "utf8")).toBe("two\n");
    expect(readdirSync(dir)).toEqual(["f"]);
    if (process.platform === "win32") return;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    replaceFile(path, "three\n", 0o640);
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  test("goes through a new file whose name nobody knows before, never into one that is there", () => {
    const path = put("old");
    const made: string[] = [];
    _setRegularFileHooksForTest({
      beforeOpen: (name) => {
        made.push(name);
        if (made.length === 2) writeFileSync(name, "not ours");
      },
    });
    replaceFile(path, "new");
    expect(codeOf(() => replaceFile(path, "newer"))).toBe("EEXIST");
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(readFileSync(made[1] as string, "utf8")).toBe("not ours");
    expect(new Set(made).size).toBe(2);
    for (const name of made) {
      expect(name.slice(0, path.length)).toBe(path);
      expect(name.slice(path.length)).toMatch(/^\.[0-9a-f]{16}\.tmp$/);
    }
  });

  test("leaves nothing behind when it can't be put there", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "f", "full"), { recursive: true });
    expect(codeOf(() => replaceFile(join(dir, "f"), "new"))).not.toBe("answered");
    expect(readdirSync(dir)).toEqual(["f"]);
    expect(codeOf(() => replaceFile(join(dir, "none", "f"), "new"))).toBe("ENOENT");
  });

  test.skipIf(process.platform === "win32")("takes the place of a link, not of its target", () => {
    const path = put("old");
    symlinkSync(path, `${path}-link`);
    replaceFile(`${path}-link`, "new");
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(lstatSync(`${path}-link`).isFile()).toBe(true);
    expect(readFileSync(`${path}-link`, "utf8")).toBe("new");
  });
});

test.skipIf(process.platform === "win32")(
  "a named pipe is never waited for and never written, whether or not something reads it",
  () => {
    const dir = tempDir();
    const path = join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const script = join(dir, "probe.ts");
    writeFileSync(
      script,
      `import { constants, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { appendRegularFile, openRegularForAppend, replaceFile, writeRegularFile } from ${JSON.stringify(join(import.meta.dir, "regular-file.ts"))};
const path = ${JSON.stringify(path)};
const code = (call) => { try { call(); return "answered"; } catch (err) { return err.code; } };
const writes = () => [
  code(() => appendRegularFile(path, "x")),
  code(() => writeRegularFile(path, "x")),
  code(() => openRegularForAppend(path)),
];
const alone = writes();
const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
const read = writes();
let got;
try { got = readSync(reader, Buffer.alloc(9)); } catch (err) { got = err.code; }
const stillPipe = lstatSync(path).isFIFO();
replaceFile(path, "new");
console.log(JSON.stringify({ alone, read, got, stillPipe, after: readFileSync(path, "utf8") }));
`,
    );
    const child = Bun.spawnSync({
      cmd: [process.execPath, script],
      env: { ...process.env },
      timeout: 10_000,
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      alone: ["ENOTREG", "ENOTREG", "ENOTREG"],
      read: ["ENOTREG", "ENOTREG", "ENOTREG"],
      // No writer is left and nothing was written: the end of the pipe.
      got: 0,
      stillPipe: true,
      after: "new",
    });
  },
  20_000, // a child process, bounded by its own deadline
);

test.skipIf(process.platform === "win32")(
  "a named pipe is refused at once by every reader",
  () => {
    const dir = tempDir();
    const path = join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const script = join(dir, "probe.ts");
    writeFileSync(
      script,
      `import { readRegularFile, readRegularHead, readRegularTail, readRegularText } from ${JSON.stringify(join(import.meta.dir, "regular-file.ts"))};
const path = ${JSON.stringify(path)};
let code;
try { readRegularText(path, 9); } catch (err) { code = err.code; }
console.log(JSON.stringify([readRegularFile(path, 9), readRegularHead(path, 9) ?? null, readRegularTail(path, 9) ?? null, code]));
`,
    );
    const child = Bun.spawnSync({
      cmd: [process.execPath, script],
      env: { ...process.env },
      timeout: 10_000,
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual([
      { kind: "unreadable", why: "not-regular" },
      null,
      null,
      "ENOTREG",
    ]);
  },
  20_000, // a child process, bounded by its own deadline
);
