/**
 * §7.6 lock policy, at the unified implementation: wait → steal-if-stale
 * (with a warning) → fail naming the holder pid. The two consuming stores
 * (continuity-store, wiki-store) pin their wrapper surfaces — error identity
 * and message prefixes — in their own lock tests; this file pins the shared
 * mechanics plus the `label`/`createError` seams the wrappers customize.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DELETE_PENDING_MAX_MS, acquireFileLock, lockCalls, withFileLock } from "./file-lock";
import { waitOutDelete } from "./index";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "file-lock-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * The error `p` rejects with, or undefined if it resolves. Taken with .then,
 * not `await expect(p).rejects`: Bun waits out the latter on a promise that
 * never settles with the test's budget disarmed, so a lock that never gave
 * up would hang the run instead of failing the test.
 */
function rejection(p: Promise<unknown>): Promise<Error | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => e as Error,
  );
}

/**
 * Stops the clock the lock policy reads, so no deadline ends a wait however
 * slow the runner, and counts its reads: an acquire reads it once to set its
 * deadline and again only after its create was refused, so a second read
 * means that waiter was turned away.
 */
function freezeClock(): { readonly reads: () => number; readonly restore: () => void } {
  const now = Date.now();
  const spy = spyOn(Date, "now").mockImplementation(() => now);
  return { reads: () => spy.mock.calls.length, restore: () => spy.mockRestore() };
}

describe("acquireFileLock", () => {
  test("creates the lock file (parent dirs included) and release() removes it", async () => {
    const lockPath = join(tmp, "store", ".lock");
    const handle = await acquireFileLock(lockPath);
    expect(existsSync(lockPath)).toBe(true);
    expect(handle.stolen).toBe(false);
    await handle.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("waits for a contended lock and wins once it frees", async () => {
    const lockPath = join(tmp, ".lock");
    const first = await acquireFileLock(lockPath);
    const clock = freezeClock();
    try {
      let settled = false;
      const second = acquireFileLock(lockPath, { waitMs: 1_000, pollMs: 10 });
      const settle = (): void => {
        settled = true;
      };
      second.then(settle, settle);
      // The first is released once the second has been turned away (a clock
      // read past the one that set its deadline), not on a timer racing it.
      while (clock.reads() < 2 && !settled) await Bun.sleep(1);
      expect(settled).toBe(false);
      await first.release();
      const handle = await second;
      expect(handle.stolen).toBe(false);
      await handle.release();
    } finally {
      clock.restore();
    }
  });

  test("fails past the deadline via createError, naming label + holder pid", async () => {
    class CustomLockError extends Error {
      override readonly name = "CustomLockError";
    }
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 4242, acquiredAt: "2026-01-01" })}\n`);
    const attempt = acquireFileLock(lockPath, {
      waitMs: 100,
      pollMs: 10,
      label: "custom-store",
      createError: (m) => new CustomLockError(m),
    });
    expect(await rejection(attempt)).toBeInstanceOf(CustomLockError);
    const again = await rejection(
      acquireFileLock(lockPath, {
        waitMs: 100,
        pollMs: 10,
        label: "custom-store",
        createError: (m) => new CustomLockError(m),
      }),
    );
    expect(again?.message).toMatch(/custom-store: .*held by pid 4242/);
  });

  test("defaults: plain Error with the file-lock label", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 7 })}\n`);
    const err = await rejection(acquireFileLock(lockPath, { waitMs: 80, pollMs: 10 }));
    expect(err?.message).toMatch(/^file-lock: /);
  });

  test("steals a stale lock (mtime older than staleMs) and records a labeled warning", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999 })}\n`);
    const past = (Date.now() - 60_000) / 1000;
    await utimes(lockPath, past, past);
    const warnings: string[] = [];
    const handle = await acquireFileLock(lockPath, {
      waitMs: 500,
      staleMs: 30_000,
      pollMs: 10,
      label: "custom-store",
      onWarn: (m) => warnings.push(m),
    });
    expect(handle.stolen).toBe(true);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("custom-store: lock_stolen");
    expect(warnings[0]).toContain("pid 999");
    await handle.release();
  });

  test("a fresh (non-stale) lock is NOT stolen", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 1 })}\n`);
    const warnings: string[] = [];
    const err = await rejection(
      acquireFileLock(lockPath, {
        waitMs: 80,
        staleMs: 30_000,
        pollMs: 10,
        onWarn: (m) => warnings.push(m),
      }),
    );
    expect(err).toBeInstanceOf(Error);
    expect(warnings).toEqual([]);
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe("withFileLock", () => {
  test("serializes two writers — the second waits for the first", async () => {
    const lockPath = join(tmp, ".lock");
    const order: string[] = [];
    const clock = freezeClock();
    try {
      let aHolds = (): void => undefined;
      const holding = new Promise<void>((r) => {
        aHolds = r;
      });
      let finishA = (): void => undefined;
      const gate = new Promise<void>((r) => {
        finishA = r;
      });
      const a = withFileLock(
        lockPath,
        async () => {
          order.push("a-start");
          aHolds();
          await gate;
          order.push("a-end");
        },
        { pollMs: 5 },
      );
      // b starts once a holds the lock (not after a head start on a timer),
      // and a finishes once b has been turned away at least once.
      await holding;
      const before = clock.reads();
      const b = withFileLock(
        lockPath,
        async () => {
          order.push("b");
        },
        { pollMs: 5 },
      );
      while (clock.reads() < before + 2 && order.length === 1) await Bun.sleep(1);
      finishA();
      await Promise.all([a, b]);
      expect(order).toEqual(["a-start", "a-end", "b"]);
    } finally {
      clock.restore();
    }
  });

  test("releases the lock even when fn throws", async () => {
    const lockPath = join(tmp, ".lock");
    const err = await rejection(
      withFileLock(lockPath, async () => {
        throw new Error("boom");
      }),
    );
    expect(err?.message).toBe("boom");
    expect(existsSync(lockPath)).toBe(false);
  });
});

// 0.7.1 (C070 residual, attacker review): the lock sits in a store directory
// any agent with a write tool can reach. On contention the policy stat()ed
// (following links) and readFile()d the holder, so a FIFO planted at the lock
// path made every writer hang for ever and a link was read through.
describe.skipIf(process.platform === "win32")("a lock path that is not a regular file", () => {
  const kinds: Array<readonly [string, (lockPath: string) => void, RegExp]> = [
    ["a FIFO", (p) => execFileSync("mkfifo", [p]), /is a FIFO, not a lock file/],
    [
      "a symlink to a regular file",
      (p) => symlinkSync(join(tmp, "target.json"), p),
      /is a symbolic link, not a lock file/,
    ],
    [
      "a dangling symlink",
      (p) => symlinkSync(join(tmp, "nowhere", "x"), p),
      /is a symbolic link, not a lock file/,
    ],
    ["a directory", (p) => mkdirSync(p), /is a directory, not a lock file/],
  ];

  for (const [name, plant, reason] of kinds) {
    test(`${name} is refused at once, naming the path, and left as it is`, async () => {
      writeFileSync(join(tmp, "target.json"), '{"pid":1,"acquiredAt":"then"}\n');
      const lockPath = join(tmp, ".lock");
      plant(lockPath);
      // Refused, not waited out: waiting out the minute it is allowed would
      // outlast the test's budget, and the budget applies (see rejection).
      const err = await rejection(acquireFileLock(lockPath, { waitMs: 60_000, label: "store" }));
      expect(err?.message).toMatch(reason);
      expect(err?.message).toContain(`store: ${lockPath} is `);
      // Nothing was removed or written through.
      expect(lstatSync(lockPath).isFile()).toBe(false);
      expect(readFileSync(join(tmp, "target.json"), "utf8")).toBe(
        '{"pid":1,"acquiredAt":"then"}\n',
      );
    });
  }

  test("every kind is exercised (guard)", () => {
    expect(kinds.length).toBe(4);
  });
});

test("a holder payload is read only up to 4 KiB", async () => {
  const lockPath = join(tmp, ".lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 4242, pad: "x".repeat(8192) }));
  const small = join(tmp, "small.lock");
  writeFileSync(small, JSON.stringify({ pid: 4242, pad: "x".repeat(1024) }));
  const fail = (p: string) =>
    acquireFileLock(p, { waitMs: 30, pollMs: 10 }).then(
      () => "",
      (e: unknown) => (e as Error).message,
    );
  expect(await fail(small)).toContain("held by pid 4242");
  expect(await fail(lockPath)).toContain("held by pid unknown");
});

/**
 * On Windows a file that is being deleted keeps its name until the last handle
 * on it closes, and that name is refused with one of three codes. The file calls,
 * the platform and the pause are replaced here, so every system runs these tests,
 * and the pause moves the clock instead of waiting.
 */
describe("a lock file that is still being deleted", () => {
  const PENDING = ["EPERM", "EACCES", "EBUSY"] as const;
  const real = { ...lockCalls };
  let clock: { mockRestore: () => void };
  let started: number;
  let now: number;
  let sleeps: number;

  beforeEach(() => {
    started = Date.now();
    now = started;
    sleeps = 0;
    clock = spyOn(Date, "now").mockImplementation(() => now);
    lockCalls.platform = "win32";
    lockCalls.sleep = async (ms) => {
      sleeps += 1;
      now += ms;
    };
  });

  afterEach(() => {
    clock.mockRestore();
    Object.assign(lockCalls, real);
  });

  const refusal = (code: string): Error =>
    Object.assign(new Error(`${code}: operation not permitted`), { code });

  /** `name` answers `codes` in turn ("" is the real call), then the real call answers. */
  function answer(name: "writeFile" | "lstat" | "unlink" | "open", codes: readonly string[]) {
    const left = [...codes];
    const seen = { calls: 0 };
    const call = real[name] as (path: string, arg: unknown) => Promise<unknown>;
    const replaced = async (path: string, arg: unknown): Promise<unknown> => {
      seen.calls += 1;
      const code = left.shift() ?? "";
      if (code !== "") throw refusal(code);
      return call(path, arg);
    };
    Object.assign(lockCalls, { [name]: replaced });
    return seen;
  }
  const times = (n: number, code: string): string[] => new Array<string>(n).fill(code);
  /** More answers than any bounded wait asks for: a wait that never ends stops failing here. */
  const ALWAYS = 1_000;

  for (const code of PENDING) {
    test(`a create refused twice with ${code} waits and then gets the lock`, async () => {
      const lockPath = join(tmp, ".lock");
      const creates = answer("writeFile", [code, code]);
      const handle = await acquireFileLock(lockPath, { pollMs: 50 });
      expect({ creates: creates.calls, sleeps, waited: now - started }).toEqual({
        creates: 3,
        sleeps: 2,
        waited: 100,
      });
      expect(handle.stolen).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
      await handle.release();
    });

    test(`${code} is thrown at once on any other platform`, async () => {
      for (const platform of ["linux", "darwin"] as const) {
        lockCalls.platform = platform;
        const creates = answer("writeFile", [code]);
        const err = await rejection(acquireFileLock(join(tmp, ".lock")));
        expect((err as NodeJS.ErrnoException).code).toBe(code);
        expect({ creates: creates.calls, sleeps }).toEqual({ creates: 1, sleeps: 0 });
      }
    });
  }

  test("any other error is thrown at once on Windows too", async () => {
    const creates = answer("writeFile", ["ENOSPC"]);
    const err = await rejection(acquireFileLock(join(tmp, ".lock")));
    expect((err as NodeJS.ErrnoException).code).toBe("ENOSPC");
    expect({ creates: creates.calls, sleeps }).toEqual({ creates: 1, sleeps: 0 });
  });

  test("a folder one may not write to still says so, two seconds later", async () => {
    answer("writeFile", times(ALWAYS, "EPERM"));
    const err = await rejection(acquireFileLock(join(tmp, ".lock"), { waitMs: 60_000 }));
    expect(err?.message).toBe("EPERM: operation not permitted");
    expect(now - started).toBe(DELETE_PENDING_MAX_MS);
  });

  test("and no later than the caller waits", async () => {
    answer("writeFile", times(ALWAYS, "EPERM"));
    const err = await rejection(
      acquireFileLock(join(tmp, ".lock"), { waitMs: 100, pollMs: 50, label: "store" }),
    );
    expect(err?.message).toBe("EPERM: operation not permitted");
    expect(now - started).toBe(100);
  });

  test("an EEXIST in between starts the two seconds anew", async () => {
    // 1.5 s of refusals, one EEXIST, 1.5 s of refusals: neither half is two seconds long.
    const creates = answer("writeFile", [...times(30, "EPERM"), "EEXIST", ...times(30, "EPERM")]);
    const handle = await acquireFileLock(join(tmp, ".lock"), { waitMs: 60_000, pollMs: 50 });
    expect(creates.calls).toBe(62);
    await handle.release();
  });

  test("a lock file that can be seen starts them anew, and is waited for as a held lock", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 4242 })}\n`);
    const gone = times(30, "ENOENT");
    // Unseen for 1.5 s, seen once, unseen for 1.5 s more: the create is refused throughout.
    answer("lstat", [...gone, "", ...gone]);
    let creates = 0;
    lockCalls.writeFile = async () => {
      creates += 1;
      if (creates <= 61) throw refusal("EPERM");
    };
    const handle = await acquireFileLock(lockPath, { waitMs: 60_000, pollMs: 50 });
    expect(creates).toBe(62);
    await handle.release();

    writeFileSync(lockPath, `${JSON.stringify({ pid: 4242 })}\n`);
    answer("lstat", []);
    answer("writeFile", times(ALWAYS, "EPERM"));
    const from = now;
    const err = await rejection(acquireFileLock(lockPath, { waitMs: 5_000, label: "store" }));
    expect(err?.message).toMatch(/^store: .*held by pid 4242 — waited 5000ms/);
    expect(now - from).toBe(5_000);
  });

  test("a refused look is a file still there: it is waited for, not asked in a loop", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 4242 })}\n`);
    const looks = answer("lstat", times(ALWAYS, "EPERM"));
    const err = await rejection(acquireFileLock(lockPath, { waitMs: 500, pollMs: 50 }));
    expect(err?.message).toContain("held by pid 4242");
    expect({ looks: looks.calls, sleeps }).toEqual({ looks: 11, sleeps: 10 });
  });

  for (const code of PENDING) {
    test(`a release refused twice with ${code} is tried again and leaves no file`, async () => {
      const lockPath = join(tmp, ".lock");
      const handle = await acquireFileLock(lockPath, { pollMs: 50 });
      const unlinks = answer("unlink", [code, code]);
      await handle.release();
      expect(existsSync(lockPath)).toBe(false);
      expect({ unlinks: unlinks.calls, sleeps }).toEqual({ unlinks: 3, sleeps: 2 });
    });
  }

  test("a release that stays refused ends after two seconds and never throws", async () => {
    const lockPath = join(tmp, ".lock");
    const handle = await acquireFileLock(lockPath);
    const unlinks = answer("unlink", times(ALWAYS, "EBUSY"));
    await handle.release();
    expect({ unlinks: unlinks.calls, waited: now - started }).toEqual({
      unlinks: 41,
      waited: DELETE_PENDING_MAX_MS,
    });
  });

  test("a release is tried once on any other platform, and once when the file is gone", async () => {
    const lockPath = join(tmp, ".lock");
    lockCalls.platform = "linux";
    const handle = await acquireFileLock(lockPath);
    const unlinks = answer("unlink", ["EPERM"]);
    await handle.release();
    expect({ unlinks: unlinks.calls, sleeps }).toEqual({ unlinks: 1, sleeps: 0 });
    lockCalls.platform = "win32";
    rmSync(lockPath);
    await handle.release();
    expect({ unlinks: unlinks.calls, sleeps }).toEqual({ unlinks: 2, sleeps: 0 });
  });

  // Before a further try the file is looked at: a release reads it, a steal lstats it.
  for (const code of PENDING) {
    for (const looks of [[code], ["", code], [code, code, code]]) {
      const which = looks.map((c) => (c === "" ? "answered" : "refused")).join(", then ");
      test(`a look ${which} with ${code} does not end a release or a steal`, async () => {
        const lockPath = join(tmp, ".lock");
        const refusedUnlinks = looks.includes("") ? [code, code] : [code];
        const handle = await acquireFileLock(lockPath);
        answer("unlink", refusedUnlinks);
        const reads = answer("open", looks);
        await handle.release();
        expect(existsSync(lockPath)).toBe(false);
        expect(reads.calls).toBe(looks.length + 1);

        writeFileSync(lockPath, `${JSON.stringify({ pid: 999 })}\n`);
        const past = (started - 60_000) / 1000;
        await utimes(lockPath, past, past);
        const unlinks = answer("unlink", refusedUnlinks);
        // The first lstat is the one that finds the lock stale.
        answer("lstat", ["", ...looks]);
        const creates = answer("writeFile", []);
        const next = await acquireFileLock(lockPath, { onWarn: () => undefined });
        expect(next.stolen).toBe(true);
        expect({ creates: creates.calls, unlinks: unlinks.calls }).toEqual({
          creates: 2,
          unlinks: refusedUnlinks.length + 1,
        });
        await next.release();
      });
    }
  }

  test("a release whose looks stay refused ends after two seconds and never throws", async () => {
    const lockPath = join(tmp, ".lock");
    const handle = await acquireFileLock(lockPath);
    const unlinks = answer("unlink", ["EPERM"]);
    answer("open", times(ALWAYS, "EPERM"));
    await handle.release();
    expect({ unlinks: unlinks.calls, waited: now - started }).toEqual({
      unlinks: 1,
      waited: DELETE_PENDING_MAX_MS,
    });
  });

  test("a lock that takes the file's place inside the refused unlink is left alone", async () => {
    const lockPath = join(tmp, ".lock");
    let unlinks = 0;
    const replaceInsideUnlink = (): void => {
      unlinks = 0;
      lockCalls.unlink = async (path) => {
        unlinks += 1;
        if (unlinks > 1) return real.unlink(path);
        rmSync(path);
        writeFileSync(path, `${JSON.stringify({ pid: 777, acquiredAt: "later" })}\n`);
        throw refusal("EPERM");
      };
    };
    const handle = await acquireFileLock(lockPath);
    replaceInsideUnlink();
    await handle.release();
    expect({ unlinks, held: readFileSync(lockPath, "utf8").includes("777") }).toEqual({
      unlinks: 1,
      held: true,
    });

    // Neither the pid nor the time alone says whose it is: this process may take the lock
    // again, and another process may take it in the same millisecond.
    for (const other of [{ acquiredAt: "later" }, { pid: 777 }]) {
      rmSync(lockPath);
      const mine = await acquireFileLock(lockPath);
      lockCalls.unlink = async (path) => {
        unlinks += 1;
        if (unlinks > 1) return real.unlink(path);
        const held = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        writeFileSync(path, `${JSON.stringify({ ...held, ...other })}\n`);
        throw refusal("EPERM");
      };
      unlinks = 0;
      await mine.release();
      expect({ unlinks, there: existsSync(lockPath) }).toEqual({ unlinks: 1, there: true });
    }

    const past = (started - 60_000) / 1000;
    await utimes(lockPath, past, past);
    replaceInsideUnlink();
    const err = await rejection(
      acquireFileLock(lockPath, { waitMs: 500, onWarn: () => undefined }),
    );
    expect(err?.message).toContain("held by pid 777");
    expect(unlinks).toBe(1);
  });

  /** While the policy sleeps, another waiter's fresh lock takes the place of the file. */
  function replaceWhileAsleep(lockPath: string): void {
    const pause = lockCalls.sleep;
    let replaced = false;
    lockCalls.sleep = async (ms) => {
      await pause(ms);
      if (replaced) return;
      replaced = true;
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, `${JSON.stringify({ pid: 777 })}\n`);
      const at = (started + 1_000) / 1000;
      await utimes(lockPath, at, at);
    };
  }

  test("trying a release again never removes the lock another waiter took meanwhile", async () => {
    const lockPath = join(tmp, ".lock");
    const handle = await acquireFileLock(lockPath);
    const unlinks = answer("unlink", ["EPERM"]);
    replaceWhileAsleep(lockPath);
    await handle.release();
    expect(readFileSync(lockPath, "utf8")).toContain("777");
    expect(unlinks.calls).toBe(1);
  });

  test("a stale lock whose removal is refused twice is stolen, with one warning", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999 })}\n`);
    const past = (started - 60_000) / 1000;
    await utimes(lockPath, past, past);
    const warnings: string[] = [];
    const unlinks = answer("unlink", ["EBUSY", "EBUSY"]);
    const handle = await acquireFileLock(lockPath, { onWarn: (m) => warnings.push(m) });
    expect(handle.stolen).toBe(true);
    expect({ unlinks: unlinks.calls, sleeps, warnings: warnings.length }).toEqual({
      unlinks: 3,
      sleeps: 2,
      warnings: 1,
    });
    await handle.release();
  });

  test("a stale lock that cannot be removed ends the wait, naming its holder", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999 })}\n`);
    const past = (started - 60_000) / 1000;
    await utimes(lockPath, past, past);
    const warnings: string[] = [];
    const unlinks = answer("unlink", times(ALWAYS, "EPERM"));
    const err = await rejection(
      acquireFileLock(lockPath, { waitMs: 100, onWarn: (m) => warnings.push(m) }),
    );
    expect(err?.message).toContain("held by pid 999");
    expect({ unlinks: unlinks.calls, warnings: warnings.length }).toEqual({
      unlinks: 41,
      warnings: 1,
    });
  });

  test("stealing again never removes the lock another waiter took meanwhile", async () => {
    const lockPath = join(tmp, ".lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid: 999 })}\n`);
    const past = (started - 60_000) / 1000;
    await utimes(lockPath, past, past);
    answer("unlink", ["EPERM"]);
    replaceWhileAsleep(lockPath);
    const err = await rejection(
      acquireFileLock(lockPath, { waitMs: 500, onWarn: () => undefined }),
    );
    expect(err?.message).toContain("held by pid 777");
    expect(readFileSync(lockPath, "utf8")).toContain("777");
  });

  describe("waitOutDelete, for locks made by hand", () => {
    test("runs at once, and again only while Windows refuses", async () => {
      let runs = 0;
      const got = waitOutDelete(() => {
        runs += 1;
        if (runs < 3) throw refusal("EPERM");
        return "done";
      });
      expect(runs).toBe(1);
      expect(await got).toBe("done");
      expect({ runs, sleeps, waited: now - started }).toEqual({ runs: 3, sleeps: 2, waited: 100 });
    });

    test("throws the last refusal after two seconds, and anything else at once", async () => {
      const refuse = (code: string) => (): never => {
        throw refusal(code);
      };
      expect((await rejection(waitOutDelete(refuse("EBUSY"))))?.message).toContain("EBUSY");
      expect(now - started).toBe(DELETE_PENDING_MAX_MS);
      sleeps = 0;
      expect((await rejection(waitOutDelete(refuse("ENOENT"))))?.message).toContain("ENOENT");
      lockCalls.platform = "linux";
      expect((await rejection(waitOutDelete(refuse("EPERM"))))?.message).toContain("EPERM");
      expect(sleeps).toBe(0);
    });
  });
});
