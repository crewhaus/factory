/**
 * `runToEnd`: what a program prints, on both streams and whole, with the program's own end.
 *
 * That a text can be lost at all only shows on a busy Mac now and then, so no test here
 * tries to see it. The one that stands for it asks the child what its output is: a file
 * without a name, never a pipe.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunToEndOptions, type RunToEndResult, runToEnd } from "./run-to-end";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-run-to-end-")));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const posix = process.platform !== "win32";
const NONE = Number.POSITIVE_INFINITY;
const MIB = 1024 * 1024;

const run = (
  cmd: readonly string[],
  more: Partial<Omit<RunToEndOptions, "cmd">> = {},
): RunToEndResult => runToEnd({ cmd, timeoutMs: NONE, maxOutputBytes: MIB, ...more });
/** This Bun, running `source`. */
const evaluate = (
  source: string,
  more: Partial<Omit<RunToEndOptions, "cmd">> = {},
): RunToEndResult => run([process.execPath, "-e", source], more);

/** `work` with a variable of this process set, or gone, and put back afterwards. */
function withVariable<T>(name: string, value: string | undefined, work: () => T): T {
  const before = process.env[name];
  const set = (to: string | undefined): void => {
    if (to === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = to;
  };
  set(value);
  try {
    return work();
  } finally {
    set(before);
  }
}

const CLEAN_END = { exitCode: 0, signal: null, timedOut: false, truncated: false };

describe("what a program printed", () => {
  test("both streams come back whole, each as itself, far past what a pipe holds", () => {
    const ran = evaluate(
      `const { writeSync } = require("node:fs");
       const all = (fd, text) => { for (let at = 0; at < text.length; ) at += writeSync(fd, text.slice(at)); };
       all(1, "0123456789".repeat(30000));
       all(2, "abcdefghij".repeat(20000));`,
    );
    expect(ran).toMatchObject(CLEAN_END);
    expect(ran.stdout === "0123456789".repeat(30_000)).toBe(true);
    expect(ran.stderr === "abcdefghij".repeat(20_000)).toBe(true);
  }, 20_000); // slow by construction: a Bun is started

  test("an exit code other than 0 comes with what was printed", () => {
    const ran = evaluate('console.log("out"); console.error("err"); process.exit(7);');
    expect(ran).toEqual({
      ...CLEAN_END,
      exitCode: 7,
      stdout: "out\n",
      stderr: "err\n",
    });
  }, 20_000); // slow by construction: a Bun is started

  test.if(posix)(
    "the program's output is a file without a name that only this user may open",
    () => {
      const ran = evaluate(
        `const { fstatSync } = require("node:fs");
       const of = (fd) => { const s = fstatSync(fd); return [s.isFile(), s.nlink, (s.mode & 0o777).toString(8)]; };
       console.log(JSON.stringify([of(1), of(2)]));`,
      );
      expect(JSON.parse(ran.stdout)).toEqual([
        [true, 0, "600"],
        [true, 0, "600"],
      ]);
    },
    20_000, // slow by construction: a Bun is started
  );

  test.if(posix)("the temp folder holds nothing of it, while the program runs or after", () => {
    const folder = join(scratch, "listed");
    mkdirSync(folder);
    const ran = withVariable("TMPDIR", folder, () =>
      run(["sh", "-c", 'ls -A "$1"; echo listed', "sh", folder], { stdin: "given" }),
    );
    expect(ran.stdout).toBe("listed\n");
    expect(readdirSync(folder)).toEqual([]);
  });

  test.if(posix)("what is given on standard input is read from its start, whole", () => {
    const text = "line of input\n".repeat(22_000);
    expect(run(["cat"], { stdin: text }).stdout === text).toBe(true);
    expect(run(["cat"], { stdin: new TextEncoder().encode("bytes") }).stdout).toBe("bytes");
    expect(run(["cat"]).stdout).toBe("");
  });

  test.if(posix)("an answer is cut at the limit, never inside a character, and says so", () => {
    // Nine bytes: seven letters and one character of two.
    const text = (maxOutputBytes: number) =>
      run(["printf", "%s", "abcdefg\u00e9"], { maxOutputBytes });
    expect(text(9)).toMatchObject({ stdout: "abcdefg\u00e9", truncated: false });
    expect(text(8)).toMatchObject({ stdout: "abcdefg", truncated: true, exitCode: 0 });
    expect(text(0)).toMatchObject({ stdout: "", truncated: true });
    const onStderr = run(["sh", "-c", "echo out; echo longer >&2"], { maxOutputBytes: 4 });
    expect(onStderr).toMatchObject({ stdout: "out\n", stderr: "long", truncated: true });
  });

  test("a byte order mark at the start is part of it", () => {
    const ran = evaluate("process.stdout.write(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63]))");
    expect(ran).toMatchObject(CLEAN_END);
    expect(ran.stdout).toBe("\uFEFFabc");
  }, 20_000); // slow by construction: a Bun is started

  test.if(posix)("a stream the program opens again keeps what it prints from then on", () => {
    // On Linux the second open empties the file. On macOS it is the same open file.
    const ran = run([
      "sh",
      "-c",
      "echo first; echo second > /dev/stdout; echo third; echo 1 >&2; echo 2 > /dev/stderr; echo 3 >&2",
    ]);
    expect(ran).toMatchObject(CLEAN_END);
    expect(ran.stdout).toEndWith("second\nthird\n");
    expect(ran.stderr).toEndWith("2\n3\n");
  });

  test.if(posix)(
    "what is printed after the output was emptied starts at its start",
    () => {
      const ran = evaluate(
        `const { ftruncateSync, writeSync } = require("node:fs");
         for (const fd of [1, 2]) { writeSync(fd, "before"); ftruncateSync(fd, 0); writeSync(fd, "after"); }`,
      );
      expect(ran).toMatchObject({ ...CLEAN_END, stdout: "after", stderr: "after" });
    },
    20_000, // slow by construction: a Bun is started
  );
});

describe("how a program ends", () => {
  test.if(posix)(
    "past the time limit it is killed, even when it ignores SIGTERM",
    () => {
      const ran = run(["sh", "-c", "trap '' TERM; echo hi; exec sleep 10"], { timeoutMs: 2_000 });
      expect(ran).toMatchObject({
        timedOut: true,
        exitCode: null,
        signal: "SIGKILL",
        stdout: "hi\n",
      });
    },
    20_000, // it waits for the limit
  );

  test.if(posix)("a program that dies of a signal of its own did not run out of time", () => {
    const ran = run(["sh", "-c", "echo hi; kill -TERM $$"], { timeoutMs: 60_000 });
    expect(ran).toMatchObject({
      timedOut: false,
      exitCode: null,
      signal: "SIGTERM",
      stdout: "hi\n",
    });
  });

  test.if(posix)(
    "a process it leaves in the background is not waited for",
    () => {
      const ran = run(["sh", "-c", "sleep 60 & echo $!"]);
      const pid = Number(ran.stdout.trim());
      expect(pid).toBeGreaterThan(1);
      // Throws when it is gone: the helper had then waited for whoever holds the files.
      process.kill(pid, "SIGKILL");
      expect(ran).toMatchObject(CLEAN_END);
    },
    20_000,
  ); // so that waiting for it fails on the kill above, or on this

  test("a program that is not installed, or a folder that is not there, is said and not thrown", () => {
    const missing = run(["crewhaus-no-such-program"]);
    expect(missing).toMatchObject({ exitCode: null, signal: null, spawnErrorCode: "ENOENT" });
    expect(missing.spawnError).toContain("crewhaus-no-such-program");
    const nowhere = evaluate("0", { cwd: join(scratch, "no-such-folder") });
    expect(nowhere).toMatchObject({ exitCode: null, spawnErrorCode: "ENOENT" });
    expect(run([]).spawnError).toBeString();
  });

  test.if(posix)("where no file for its output can be made, the program is not started", () => {
    const file = join(scratch, "a-file");
    writeFileSync(file, "");
    const marker = join(scratch, "was-started");
    for (const temp of [join(scratch, "no-such-temp"), join(file, "below")]) {
      const ran = withVariable("TMPDIR", temp, () => run(["touch", marker]));
      expect(ran.spawnError).toStartWith("no file for the program's output could be made: ");
      expect(ran.spawnError).toContain(temp);
      // An ENOENT here would read as "not installed".
      expect(ran).not.toHaveProperty("spawnErrorCode");
      expect(ran.exitCode).toBeNull();
      expect(existsSync(marker)).toBe(false);
    }
    expect(run(["touch", marker]).exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  test.if(posix)("`filesIn` is where its files are made, whatever the temp folder is", () => {
    const missing = join(scratch, "no-such-temp");
    const input = { stdin: "in and out", filesIn: scratch };
    const ran = withVariable("TMPDIR", missing, () => run(["cat"], input));
    expect(ran).toMatchObject({ ...CLEAN_END, stdout: "in and out" });
    const refused = run(["cat"], { filesIn: missing });
    expect(refused.spawnError).toContain(missing);
    expect(refused.exitCode).toBeNull();
  });
});

describe("how often it is started", () => {
  test.if(posix)(
    "once, whatever comes of it: nothing printed, a failure, or the time limit",
    () => {
      const lines = join(scratch, "starts");
      const starts = (script: string, timeoutMs = NONE) => {
        writeFileSync(lines, "");
        const ran = run(["sh", "-c", script, "sh", lines], { timeoutMs });
        return { ran, lines: readFileSync(lines, "utf8") };
      };
      const silent = starts('echo x >> "$1"');
      expect(silent.ran).toMatchObject({ ...CLEAN_END, stdout: "", stderr: "" });
      expect(silent.lines).toBe("x\n");

      const failed = starts('echo x >> "$1"; exit 3');
      expect(failed.ran.exitCode).toBe(3);
      expect(failed.lines).toBe("x\n");

      const signalled = starts('echo x >> "$1"; kill -TERM $$');
      expect(signalled.ran.signal).toBe("SIGTERM");
      expect(signalled.lines).toBe("x\n");

      const late = starts('echo x >> "$1"; exec sleep 10', 2_000);
      expect(late.ran.timedOut).toBe(true);
      expect(late.lines).toBe("x\n");
    },
    20_000, // it waits for the limit
  );
});

describe("what it is given", () => {
  test.if(posix)("without `env`, the environment is this process's as it is now", () => {
    const ask = ["sh", "-c", 'echo "$CREWHAUS_RUN_TO_END:${HOME-gone}"'];
    const ran = withVariable("CREWHAUS_RUN_TO_END", "set later", () =>
      withVariable("HOME", undefined, () => run(ask)),
    );
    expect(ran.stdout).toBe("set later:gone\n");
    expect(run(ask, { env: { PATH: process.env["PATH"], HOME: undefined } }).stdout).toBe(
      ":gone\n",
    );
  });

  test("a limit that is no limit is refused before anything is started", () => {
    const marker = join(scratch, "refused");
    const source = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`;
    for (const bad of [Number.NaN, 0, -1]) {
      expect(() => evaluate(source, { timeoutMs: bad })).toThrow(RangeError);
    }
    for (const bad of [Number.NaN, -1, NONE]) {
      expect(() => evaluate(source, { maxOutputBytes: bad })).toThrow(RangeError);
    }
    expect(existsSync(marker)).toBe(false);
  });

  test.if(posix)("no descriptor stays open, whatever came of the call", () => {
    const open = (): number => readdirSync("/dev/fd").length;
    run(["true"]);
    const before = open();
    for (let i = 0; i < 5; i++) {
      run(["true"], { stdin: "given" });
      run(["crewhaus-no-such-program"], { stdin: "given" });
      run(["sh", "-c", "exit 3"]);
      withVariable("TMPDIR", join(scratch, "no-such-temp"), () => run(["true"]));
    }
    expect(open()).toBe(before);
  });
});
