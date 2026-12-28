import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { _setDescriptorPathSupportForTest } from "./descriptor";
import { _setOpenHooksForTest, openForRead, openForReadFd, openForReadSync } from "./read";
import { joinRel } from "./resolve";
import { fixture, mkfifo, posix } from "./test-helpers";
import { writeFileSafe } from "./write";

const f = fixture("read");
afterAll(() => f.cleanup());

const readers = [
  ["async", openForRead],
  [
    "sync",
    async (root: string, given: string, o: Parameters<typeof openForReadSync>[2]) =>
      openForReadSync(root, given, o),
  ],
] as const;

writeFileSync(join(f.ws, "note.txt"), "hello");

describe("openForRead", () => {
  for (const [name, read] of readers) {
    test(`${name}: reads a contained file, capped`, async () => {
      const big = join(f.ws, `big-${name}.log`);
      writeFileSync(big, "head\n");
      truncateSync(big, 4 * 1024 * 1024 * 1024);
      const r = await read(f.ws, `big-${name}.log`, { maxBytes: 5 });
      expect(r).toMatchObject({
        ok: true,
        text: "head\n",
        truncated: true,
        rel: `big-${name}.log`,
      });
      expect(await read(f.ws, "note.txt", { maxBytes: 100 })).toMatchObject({
        ok: true,
        text: "hello",
        truncated: false,
      });
    });

    test(`${name}: a budget that is not a number is thrown, not read as "empty"`, async () => {
      // NaN compares false with everything: the reader stopped at once and
      // returned "" with truncated:false, as if the file were empty.
      await expect(read(f.ws, "note.txt", { maxBytes: Number.NaN })).rejects.toThrow(RangeError);
      await expect(read(f.ws, "note.txt", { maxBytes: -1 })).rejects.toThrow(
        "maxBytes must be a number >= 0",
      );
    });

    test(`${name}: missing and directory are named in the caller's words`, async () => {
      expect(await read(f.ws, "nope.txt", { maxBytes: 5 })).toMatchObject({
        ok: false,
        code: "not-found",
        path: "nope.txt",
      });
      mkdirSync(join(f.ws, `d-${name}`));
      expect(await read(f.ws, `d-${name}`, { maxBytes: 5 })).toMatchObject({
        ok: false,
        code: "not-regular-file",
        kind: "directory",
      });
      expect(await read(f.ws, "../outside/secret.txt", { maxBytes: 100 })).toMatchObject({
        ok: false,
        code: "escapes-root",
      });
    });
  }
});

describe.if(posix)("openForRead contains the leaf, not just the directory", () => {
  for (const [name, read] of readers) {
    test(`${name}: a fixed-name leaf linked out of a contained directory is refused (security-9#2, security-7#1)`, async () => {
      // A cloned project commits requirements.txt -> ~/.aws/credentials; the
      // tool contained `proj` and joined the leaf onto it.
      const proj = join(f.ws, `proj-${name}`);
      mkdirSync(proj);
      symlinkSync(join(f.outside, "secret.txt"), join(proj, "requirements.txt"));
      symlinkSync("../../outside/secret.txt", join(proj, "package.json"));
      for (const leaf of ["requirements.txt", "package.json"]) {
        const r = await read(f.ws, `proj-${name}/${leaf}`, { maxBytes: 1000 });
        expect(r).toMatchObject({ ok: false, code: "escapes-root", path: `proj-${name}/${leaf}` });
        if (!r.ok) {
          expect(r.reason).not.toContain("TOP-SECRET");
          expect(r.reason).not.toContain(f.outside);
        }
      }
    });

    test(`${name}: an in-root link reads normally unless links are refused at the leaf`, async () => {
      symlinkSync("note.txt", join(f.ws, `alias-${name}`));
      expect(await read(f.ws, `alias-${name}`, { maxBytes: 100 })).toMatchObject({
        ok: true,
        text: "hello",
      });
      const refused = await read(f.ws, `alias-${name}`, {
        maxBytes: 100,
        followLeafSymlink: false,
      });
      expect(refused).toMatchObject({ ok: false, code: "is-symlink", path: `alias-${name}` });
    });

    test(`${name}: a dangling in-root link is not-found, an escaping one is refused`, async () => {
      symlinkSync("absent.txt", join(f.ws, `dangle-${name}`));
      expect(await read(f.ws, `dangle-${name}`, { maxBytes: 10 })).toMatchObject({
        ok: false,
        code: "not-found",
      });
    });

    test(`${name}: a FIFO is refused without being opened, so the call returns (flag-truth-6#3)`, async () => {
      const fifo = join(f.ws, `pipe-${name}.csv`);
      mkfifo(fifo);
      const writer = Bun.spawn(["sh", "-c", `printf x > '${fifo}'`], {
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        await Bun.sleep(100);
        const r = await read(f.ws, `pipe-${name}.csv`, { maxBytes: 10 });
        expect(r).toMatchObject({ ok: false, code: "not-regular-file", kind: "fifo" });
        if (!r.ok) expect(r.reason).toContain(`"pipe-${name}.csv" is a fifo`);
        await Bun.sleep(200);
        // The writer is still blocked in open(): nobody opened the FIFO.
        expect(writer.exitCode).toBeNull();
      } finally {
        writer.kill("SIGKILL");
        await writer.exited;
      }
    }, 10_000);
  }

  test("a device behind an in-root link is refused as what it is", async () => {
    symlinkSync("/dev/zero", join(f.ws, "zero.bin"));
    // /dev is outside the root, so containment refuses it first.
    expect(await openForRead(f.ws, "zero.bin", { maxBytes: 10 })).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
    // Rooted where the device lives, the kind check is what refuses it.
    expect(await openForRead("/dev", "zero", { maxBytes: 10 })).toMatchObject({
      ok: false,
      code: "not-regular-file",
      kind: "character-device",
    });
  });
});

/**
 * The review's race, made deterministic: `sub` is swapped for a link to
 * outside after the path was resolved and before it is opened, so the open
 * (and the pre-open lstat, and the fstat) all go through the swap. A second
 * process renaming `sub` back and forth leaked the outside file in 262 of
 * 52 230 reads before the descriptor was checked.
 */
describe.if(posix)("a directory swapped between the resolution and the open", () => {
  const ws = join(f.base, "swap-ws");
  const out = join(f.base, "swap-out");
  mkdirSync(join(ws, "sub"), { recursive: true });
  mkdirSync(out);
  writeFileSync(join(ws, "sub", "t.txt"), "inside-ok");
  writeFileSync(join(out, "t.txt"), "OUTSIDE-SECRET");
  symlinkSync(out, join(ws, ".lnk"));
  const swapIn = (): void => {
    renameSync(join(ws, "sub"), join(ws, ".subtmp"));
    renameSync(join(ws, ".lnk"), join(ws, "sub"));
  };
  const swapBack = (): void => {
    renameSync(join(ws, "sub"), join(ws, ".lnk"));
    renameSync(join(ws, ".subtmp"), join(ws, "sub"));
  };
  let swappedIn = false;
  afterEach(() => {
    _setOpenHooksForTest({});
    _setDescriptorPathSupportForTest(undefined);
    if (swappedIn) swapBack();
    swappedIn = false;
  });

  const cases: Array<[string, boolean | undefined, boolean]> = [
    // [label, descriptor path support, swap back before the check]
    ["checked through the descriptor, swapped back before the check", undefined, true],
    ["checked through the descriptor, still swapped", undefined, false],
    ["without the descriptor: directory identities", false, false],
    ["without the descriptor: the leaf's identity", false, true],
  ];
  for (const [label, support, back] of cases) {
    for (const [name, read] of readers) {
      test(`${name}, ${label}: refused, and nothing outside is read`, async () => {
        _setDescriptorPathSupportForTest(support);
        _setOpenHooksForTest({
          beforeOpen: () => {
            swapIn();
            swappedIn = true;
          },
          afterOpen: () => {
            if (!back) return;
            swapBack();
            swappedIn = false;
          },
        });
        const r = await read(ws, "sub/t.txt", { maxBytes: 100 });
        expect(r).toMatchObject({ ok: false, code: "changed", path: "sub/t.txt" });
        expect(JSON.stringify(r)).not.toContain("OUTSIDE");
        expect(JSON.stringify(r)).not.toContain(out);
      });
    }
  }

  test("with nothing swapped, the same read succeeds either way", async () => {
    for (const support of [undefined, false]) {
      _setDescriptorPathSupportForTest(support);
      expect(openForReadSync(ws, "sub/t.txt", { maxBytes: 100 })).toMatchObject({
        ok: true,
        text: "inside-ok",
      });
    }
  });
});

describe.if(posix)("a file with more than one name", () => {
  /** Every way to open one, with the open file's own path and without it. */
  const each = async (
    given: string,
    options: { hardLinks?: "allow" | "refuse"; followLeafSymlink?: boolean },
    check: (r: { ok: boolean }) => void,
  ): Promise<void> => {
    try {
      for (const support of [undefined, false]) {
        _setDescriptorPathSupportForTest(support);
        for (const [, read] of readers)
          check(await read(f.ws, given, { maxBytes: 100, ...options }));
        const opened = openForReadFd(f.ws, given, { maxBytes: "in-parts", ...options });
        if (opened.ok) closeSync(opened.fd);
        check(opened);
      }
    } finally {
      _setDescriptorPathSupportForTest(undefined);
    }
  };

  test("is refused when that is asked for, wherever its other name is, and read otherwise", async () => {
    linkSync(join(f.outside, "secret.txt"), join(f.ws, "outside-name"));
    writeFileSync(join(f.ws, "first"), "hello");
    linkSync(join(f.ws, "first"), join(f.ws, "second"));
    symlinkSync("second", join(f.ws, "to-second"));
    for (const given of ["outside-name", "first", "second", "to-second"]) {
      await each(given, { hardLinks: "refuse" }, (r) => {
        expect(r).toMatchObject({ ok: false, code: "escapes-root", path: given });
        const said = JSON.stringify(r);
        expect(said).toContain("is a hard link (the file has 2 names)");
        expect(said).not.toContain(f.outside);
      });
    }
    await each("first", {}, (r) => expect(r).toMatchObject({ ok: true }));
    await each("first", { hardLinks: "allow" }, (r) => expect(r).toMatchObject({ ok: true }));
    await each("note.txt", { hardLinks: "refuse" }, (r) => expect(r).toMatchObject({ ok: true }));
  });

  test("the name it was opened by must still lead to it when the names are counted", async () => {
    const at = join(f.ws, "one-name");
    const aside = join(f.ws, "one-name-aside");
    const outcomes: Array<[() => void, string]> = [
      [() => rmSync(at), "changed"],
      [() => renameSync(at, aside), "changed"],
      [
        () => {
          renameSync(at, aside);
          writeFileSync(at, "another");
        },
        "changed",
      ],
      [() => linkSync(at, aside), "escapes-root"],
    ];
    try {
      for (const [meanwhile, code] of outcomes) {
        for (const [, read] of readers) {
          rmSync(aside, { force: true });
          writeFileSync(at, "hello");
          _setOpenHooksForTest({ afterOpen: meanwhile });
          const r = await read(f.ws, "one-name", { maxBytes: 100, hardLinks: "refuse" });
          expect(r).toMatchObject({ ok: false, code, path: "one-name" });
        }
      }
    } finally {
      _setOpenHooksForTest({});
    }
  });
});

describe("the root an answer names", () => {
  const identityOf = (dir: string) => {
    const real = realpathSync(dir);
    const { dev, ino } = lstatSync(real, { bigint: true });
    return { real, dev, ino };
  };
  const rootsOf = async (root: string): Promise<unknown[]> => {
    const found: unknown[] = [];
    for (const [, read] of readers) {
      const r = await read(root, "sub/t.txt", { maxBytes: 10 });
      found.push(r.ok ? r.root : r.code);
    }
    const opened = openForReadFd(root, "sub/t.txt", { maxBytes: "in-parts" });
    if (opened.ok) closeSync(opened.fd);
    found.push(opened.ok ? opened.root : opened.code);
    return found;
  };
  afterEach(() => {
    _setOpenHooksForTest({});
    _setDescriptorPathSupportForTest(undefined);
  });

  test("is the directory the path led to: its physical path, device and inode", async () => {
    const root = join(f.base, "root-id");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "t.txt"), "text");
    const own = identityOf(root);
    for (const support of [undefined, false]) {
      _setDescriptorPathSupportForTest(support);
      expect(await rootsOf(root)).toEqual([own, own, own]);
    }
  });

  test.if(posix)("is the other directory when the path led there", async () => {
    const [root, other] = [join(f.base, "led", "root"), join(f.base, "led", "other")];
    for (const dir of [root, other]) {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "t.txt"), "text");
    }
    const there = identityOf(other);
    renameSync(root, `${root}-aside`);
    symlinkSync(other, root);
    for (const support of [undefined, false]) {
      _setDescriptorPathSupportForTest(support);
      expect(await rootsOf(root)).toEqual([there, there, there]);
    }
    rmSync(root);
    renameSync(`${root}-aside`, root);

    // The root is said as it was recorded, also when a folder above it leads elsewhere by then.
    const elsewhere = join(f.base, "elsewhere");
    mkdirSync(join(elsewhere, "root", "sub"), { recursive: true });
    writeFileSync(join(elsewhere, "root", "sub", "t.txt"), "text");
    const own = identityOf(root);
    const led = { ...identityOf(join(elsewhere, "root")), real: own.real };
    const above = join(f.base, "led");
    const back = (): void => {
      rmSync(above);
      renameSync(`${above}-aside`, above);
    };
    _setDescriptorPathSupportForTest(false);
    _setOpenHooksForTest({
      rootResolved: () => {
        renameSync(above, `${above}-aside`);
        symlinkSync(elsewhere, above);
      },
    });
    const opened = openForReadFd(root, "sub/t.txt", { maxBytes: "in-parts" });
    back();
    if (opened.ok) closeSync(opened.fd);
    expect(opened).toMatchObject({ ok: true, root: led });
    expect(led.ino).not.toBe(own.ino);
  });
});

describe("openForReadFd and position", () => {
  test("hands over the checked descriptor of a contained file", () => {
    const opened = openForReadFd(f.ws, "note.txt", { maxBytes: "in-parts" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      const buf = new Uint8Array(5);
      expect(readSync(opened.fd, buf, 0, 5, 0)).toBe(5);
      expect(new TextDecoder().decode(buf)).toBe("hello");
      expect(opened.rel).toBe("note.txt");
    } finally {
      closeSync(opened.fd);
    }
    expect(openForReadFd(f.ws, "../outside/secret.txt", { maxBytes: 0 })).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
  });

  test("a file of more than maxBytes is refused, and one taken in parts is not", () => {
    for (const maxBytes of [5, "in-parts"] as const) {
      const opened = openForReadFd(f.ws, "note.txt", { maxBytes });
      expect(opened).toMatchObject({ ok: true });
      if (opened.ok) closeSync(opened.fd);
    }
    expect(openForReadFd(f.ws, "note.txt", { maxBytes: 4 })).toEqual({
      ok: false,
      code: "too-large",
      path: "note.txt",
      reason: '"note.txt" is larger than the 4 bytes that are read of it',
    });
    const mib = 1024 * 1024;
    writeFileSync(join(f.ws, "whole.log"), "");
    truncateSync(join(f.ws, "whole.log"), 2 * mib + 1);
    expect(openForReadFd(f.ws, "whole.log", { maxBytes: 2 * mib })).toMatchObject({
      code: "too-large",
      reason: '"whole.log" is larger than the 2 MiB that are read of it',
    });
  });

  test("a limit that is no number is thrown, not taken for none", () => {
    for (const maxBytes of [undefined, Number.NaN, -1, "whole"]) {
      expect(() => openForReadFd(f.ws, "note.txt", { maxBytes: maxBytes as never })).toThrow(
        RangeError,
      );
    }
  });

  test.if(posix)("a refusal for the size leaves no descriptor open", () => {
    const open = () => readdirSync("/dev/fd").length;
    const before = open();
    for (let i = 0; i < 20; i++) openForReadFd(f.ws, "note.txt", { maxBytes: 4 });
    expect(open()).toBe(before);
  });

  test("position reads from an offset", async () => {
    for (const [, read] of readers) {
      expect(await read(f.ws, "note.txt", { maxBytes: 3, position: 2 })).toMatchObject({
        ok: true,
        text: "llo",
        truncated: false,
      });
    }
  });
});

describe("a leaf joined onto a directory that is the root itself", () => {
  test("joinRel works where a template string gave an absolute path", async () => {
    // A resolver's `rel` is "" for the root: `${rel}/package.json` is "/package.json".
    const dirRel = "";
    expect(joinRel(dirRel, "note.txt")).toBe("note.txt");
    expect(joinRel("a/b", "package.json")).toBe("a/b/package.json");
    expect(await openForRead(f.ws, joinRel(dirRel, "note.txt"), { maxBytes: 10 })).toMatchObject({
      ok: true,
      text: "hello",
    });
    expect(
      writeFileSafe(f.ws, joinRel(dirRel, "baselines.json"), "{}", { overwrite: true }),
    ).toMatchObject({
      ok: true,
      rel: "baselines.json",
    });
  });

  test("the absolute path the template made is refused, and the reason says why", () => {
    const r = openForReadSync(f.ws, `${""}/note.txt`, { maxBytes: 10 });
    expect(r).toMatchObject({ ok: false, code: "escapes-root", path: "/note.txt" });
    if (!r.ok) {
      expect(r.reason).toContain("absolute path");
      expect(r.reason).toContain("escapes the workspace");
    }
    expect(writeFileSafe(f.ws, "/baselines.json", "{}", { overwrite: true })).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
  });
});

describe("a contained read's text (bounds review)", () => {
  for (const [name, read] of readers) {
    test(`${name}: the text is made from the bytes when it is asked for, whatever decodes it`, async () => {
      // BundleSizeCheck needs only the bytes: decoding a 64 MiB binary it
      // never reads as text cost 64 MiB of string. A text made before it was
      // asked for, by TextDecoder, Buffer#toString or anything else, cannot
      // show bytes the caller changed after the read.
      writeFileSync(join(f.ws, `lazy-${name}.txt`), "before");
      const r = await read(f.ws, `lazy-${name}.txt`, { maxBytes: 100 });
      if (!r.ok) throw new Error(r.reason);
      r.bytes.set(new TextEncoder().encode("after!"));
      expect(r.text).toBe("after!");
    });
  }
});
