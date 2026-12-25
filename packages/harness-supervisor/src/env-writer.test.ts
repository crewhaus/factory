/**
 * The `.env` writer, against the reader that builds every spawn environment.
 *
 * The writer's encoding and `parseEnvText`'s decoding are two halves of one
 * format, so the load-bearing property is the round trip: what goes in comes
 * back byte for byte. Around it: the line edits keep the operator's file as
 * they left it, a refusal names the variable and never the value, and the
 * file ends up 0600 however loose it was.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_FILE_MAX_BYTES } from "./env-read";
import {
  ENV_ASSIGN_RE,
  ENV_KEY_RE,
  ENV_STUB_RE,
  EnvWriteError,
  unsetEnvVar,
  upsertEnvVar,
  writeEnvFile,
} from "./env-writer";
import { RESERVED_ENV_NAMES } from "./job-kinds";
import { parseEnvText } from "./spawn-contracts";

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop() as string, { recursive: true, force: true });
});

function envPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "env-writer-"));
  scratch.push(dir);
  return join(dir, ".env");
}

const read = (path: string): string => readFileSync(path, "utf8");

describe("upsertEnvVar → parseEnvText round trip", () => {
  const values: ReadonlyArray<readonly [label: string, value: string]> = [
    ["a double quote", 'a"b'],
    ["a backslash", "a\\b"],
    ["a spaced hash", "a b # c"],
    ["the empty string", ""],
    ["unicode", "clé-✓-日本"],
    ["a plain token", "plain-token_1.2"],
  ];
  for (const [label, value] of values) {
    test(`returns the original bytes for ${label}`, () => {
      const path = envPath();
      upsertEnvVar(path, "SECRET", value);
      expect(parseEnvText(read(path))["SECRET"]).toBe(value);
      // Rewriting in place must not compound the escaping.
      upsertEnvVar(path, "SECRET", value);
      expect(parseEnvText(read(path))["SECRET"]).toBe(value);
      expect(
        read(path)
          .split("\n")
          .filter((line) => line !== ""),
      ).toHaveLength(1);
    });
  }
});

describe("line edits", () => {
  test("a new key is appended and reported as such", () => {
    const path = envPath();
    writeFileSync(path, "FIRST=one\n");
    expect(upsertEnvVar(path, "SECOND", "two")).toEqual({
      variable: "SECOND",
      state: "set",
      how: "appended",
      file: ".env",
    });
    expect(read(path)).toBe("FIRST=one\nSECOND=two\n");
  });

  test("replacing an assignment keeps its `export ` prefix and its place", () => {
    const path = envPath();
    writeFileSync(path, "# header\nexport TOKEN=old\nOTHER=x\n");
    expect(upsertEnvVar(path, "TOKEN", "new").how).toBe("replaced");
    expect(read(path)).toBe("# header\nexport TOKEN=new\nOTHER=x\n");
  });

  test("a `# KEY=` stub is promoted in place", () => {
    const path = envPath();
    writeFileSync(path, "A=1\n# TOKEN=\nB=2\n");
    expect(upsertEnvVar(path, "TOKEN", "set-now").how).toBe("uncommented");
    expect(read(path)).toBe("A=1\nTOKEN=set-now\nB=2\n");
  });

  test("unset writes `# KEY=` in place, appends one for an unknown key, and is idempotent", () => {
    const path = envPath();
    writeFileSync(path, "KEEP=yes\nDROP=no\n");
    expect(unsetEnvVar(path, "DROP")).toEqual({
      variable: "DROP",
      state: "commented-stub",
      how: "commented",
      file: ".env",
    });
    expect(read(path)).toBe("KEEP=yes\n# DROP=\n");
    unsetEnvVar(path, "DROP");
    expect(read(path)).toBe("KEEP=yes\n# DROP=\n");
    expect(unsetEnvVar(path, "NEVER_SET").how).toBe("appended");
    expect(read(path)).toBe("KEEP=yes\n# DROP=\n# NEVER_SET=\n");
  });

  test("a missing file is created holding just the one line", () => {
    const path = envPath();
    upsertEnvVar(path, "ONLY", "value");
    expect(read(path)).toBe("ONLY=value\n");
  });
});

describe("refusals", () => {
  const value = ["refused", "value", "0123456789"].join("-");

  test("a newline or a NUL in the value is refused, naming the key and not the value", () => {
    for (const bad of [`${value}\nsecond-line`, `${value}\u0000tail`]) {
      const path = envPath();
      writeFileSync(path, "KEEP=yes\n");
      let caught: unknown;
      try {
        upsertEnvVar(path, "MULTI_KEY", bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EnvWriteError);
      const message = (caught as Error).message;
      expect(message).toBe(
        "the value for MULTI_KEY contains a newline — .env cannot represent that",
      );
      expect(message).not.toContain(value);
      // Refused before anything was written.
      expect(read(path)).toBe("KEEP=yes\n");
    }
  });

  test("a bad name is refused by both writers, and the file is left alone", () => {
    for (const name of ["1ABC", "BAD-NAME", "WITH SPACE", "", "A".repeat(129)]) {
      const path = envPath();
      writeFileSync(path, "KEEP=yes\n");
      expect(() => upsertEnvVar(path, name, value)).toThrow(EnvWriteError);
      expect(() => unsetEnvVar(path, name)).toThrow(EnvWriteError);
      try {
        upsertEnvVar(path, name, value);
      } catch (err) {
        expect((err as Error).message).toBe(`"${name}" is not a valid variable name`);
        expect((err as Error).message).not.toContain(value);
      }
      expect(read(path)).toBe("KEEP=yes\n");
    }
    expect(ENV_KEY_RE.test("A".repeat(128))).toBe(true);
  });

  test("a filesystem failure is NOT a refusal — it is thrown as it came", () => {
    const path = envPath();
    mkdirSync(path); // a directory where the file should be
    let caught: unknown;
    try {
      upsertEnvVar(path, "PLAIN", "value");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(EnvWriteError);
  });
});

describe("a write follows only a whole read of a regular file", () => {
  const value = ["kept", "out", "0123456789"].join("-");
  const refusal = (write: () => unknown): string => {
    try {
      write();
    } catch (err) {
      expect(err).toBeInstanceOf(EnvWriteError);
      return (err as Error).message;
    }
    throw new Error("the write was not refused");
  };

  test("a file past the cap is refused, naming the key and the file, and left as it was", () => {
    const path = envPath();
    writeFileSync(path, "KEEP=yes\n");
    truncateSync(path, ENV_FILE_MAX_BYTES + 1);
    for (const write of [
      () => upsertEnvVar(path, "ADDED", value),
      () => unsetEnvVar(path, "ADDED"),
    ]) {
      const message = refusal(write);
      expect(message).toContain("ADDED");
      expect(message).toContain(".env");
      expect(message).toContain("1 MiB");
      expect(message).not.toContain(value);
      expect(message).not.toContain(path);
    }
    expect(statSync(path).size).toBe(ENV_FILE_MAX_BYTES + 1);
    expect(read(path).startsWith("KEEP=yes\n\u0000")).toBe(true);
  });

  test("a write that would take the file past the cap is refused, and the file is left as it was", () => {
    const path = envPath();
    const content = `KEEP=${"x".repeat(ENV_FILE_MAX_BYTES - 10)}\n`;
    writeFileSync(path, content);
    expect(refusal(() => upsertEnvVar(path, "ADDED", value))).toContain("1 MiB");
    expect(read(path) === content).toBe(true);
  });

  test("a shorter write leaves nothing of the longer text behind", () => {
    const path = envPath();
    writeFileSync(path, `LONG=${"x".repeat(500)}\nKEEP=yes\n`);
    upsertEnvVar(path, "LONG", "y");
    expect(read(path)).toBe("LONG=y\nKEEP=yes\n");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a file that can't be read is not rewritten, and the failure is thrown as it came",
    () => {
      const path = envPath();
      writeFileSync(path, "KEEP=yes\n");
      chmodSync(path, 0o200);
      for (const write of [
        () => upsertEnvVar(path, "ADDED", value),
        () => unsetEnvVar(path, "ADDED"),
      ]) {
        let caught: unknown;
        try {
          write();
        } catch (err) {
          caught = err;
        }
        expect((caught as { code?: unknown }).code).toBe("EACCES");
        expect(caught).not.toBeInstanceOf(EnvWriteError);
      }
      chmodSync(path, 0o600);
      expect(read(path)).toBe("KEEP=yes\n");
    },
  );

  // Each call runs in a child with a deadline: one that waited is killed and fails here.
  test.skipIf(process.platform === "win32")(
    "a named pipe is refused at once and stays a pipe",
    () => {
      const path = envPath();
      const made = Bun.spawnSync({ cmd: ["mkfifo", path], env: { ...process.env } });
      expect(made.exitCode).toBe(0);
      const script = `${path}-probe.ts`;
      writeFileSync(
        script,
        `import { closeSync, constants, openSync, readSync } from "node:fs";
import { EnvWriteError, unsetEnvVar, upsertEnvVar, writeEnvFile } from ${JSON.stringify(join(import.meta.dir, "env-writer.ts"))};
const path = ${JSON.stringify(path)};
const outcome = (write: () => unknown): string => {
  try {
    write();
    return "written";
  } catch (err) {
    return err instanceof EnvWriteError ? "refused" : "thrown";
  }
};
const answers = {
  upsert: outcome(() => upsertEnvVar(path, "A", "1")),
  unset: outcome(() => unsetEnvVar(path, "A")),
  direct: outcome(() => writeEnvFile(path, ["A=1"], "A")) !== "written",
};
// A pipe somebody reads can be opened for writing: it is refused for what it is.
const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
const read = outcome(() => writeEnvFile(path, ["A=1"], "A"));
let arrived = 0;
try {
  arrived = readSync(reader, Buffer.alloc(16), 0, 16, null);
} catch {
  // nothing in the pipe
}
closeSync(reader);
console.log(JSON.stringify({ ...answers, read, arrived }));
`,
      );
      const child = Bun.spawnSync({
        cmd: [process.execPath, script],
        env: { ...process.env },
        timeout: 10_000,
      });
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString().trim())).toEqual({
        upsert: "refused",
        unset: "refused",
        direct: true,
        read: "refused",
        arrived: 0,
      });
      expect(statSync(path).isFIFO()).toBe(true);
    },
    20_000, // a child process, bounded by its own deadline
  );
});

describe("the file mode", () => {
  test("is 0600 after a write, even over a 0644 file", () => {
    const path = envPath();
    writeFileSync(path, "LOOSE=yes\n", { mode: 0o644 });
    upsertEnvVar(path, "TIGHT", "now");
    const mode = statSync(path).mode & 0o777;
    // Windows has no POSIX mode bits: `stat` reports 0666 for any writable
    // file, and `chmod` only toggles read-only. The 0600 claim is a POSIX
    // claim; owner read+write is what is assertable there.
    if (process.platform === "win32") expect(mode & 0o600).toBe(0o600);
    else expect(mode).toBe(0o600);
  });

  test.skipIf(process.platform === "win32")(
    "is set on the file that was written, never on what has its name by then",
    () => {
      const path = envPath();
      writeFileSync(path, "LOOSE=yes\n", { mode: 0o644 });
      const other = `${path}-other`;
      writeFileSync(other, "theirs\n");
      chmodSync(other, 0o644);
      const real = fs.writeSync;
      // The name becomes a link to another file once the writer has its own file open.
      const spy = spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof real>) => {
        if (!existsSync(`${path}-moved`)) {
          renameSync(path, `${path}-moved`);
          symlinkSync(other, path);
        }
        return real(...args);
      }) as typeof real);
      try {
        writeEnvFile(path, ["A=1"], "A");
      } finally {
        spy.mockRestore();
      }
      expect(statSync(`${path}-moved`).mode & 0o777).toBe(0o600);
      expect(readFileSync(`${path}-moved`, "utf8")).toBe("A=1\n");
      expect(statSync(other).mode & 0o777).toBe(0o644);
      expect(readFileSync(other, "utf8")).toBe("theirs\n");
    },
  );
});

describe("the line grammar the readers share", () => {
  test("an assignment and a stub are told apart, with or without `export `", () => {
    expect("export TOKEN=x".match(ENV_ASSIGN_RE)?.[1]).toBe("TOKEN");
    expect("  TOKEN = x".match(ENV_ASSIGN_RE)?.[1]).toBe("TOKEN");
    expect("# TOKEN=".match(ENV_ASSIGN_RE)).toBeNull();
    expect("# TOKEN=".match(ENV_STUB_RE)?.[1]).toBe("TOKEN");
    expect("#TOKEN=".match(ENV_STUB_RE)?.[1]).toBe("TOKEN");
    expect("# a comment about TOKEN".match(ENV_STUB_RE)).toBeNull();
  });
});

describe("a name CrewHaus sets for the commands it starts is never written to an env file", () => {
  const mixed = (name: string): string =>
    [...name].map((c, i) => (i % 2 === 0 ? c.toLowerCase() : c)).join("");

  for (const name of RESERVED_ENV_NAMES) {
    for (const spelling of [name, name.toLowerCase(), mixed(name)]) {
      test(`${spelling} is refused, naming it, and the file is left as it was`, () => {
        const path = envPath();
        writeFileSync(path, "# a comment\nGREETING=hi\n");
        const before = read(path);
        let caught: unknown;
        try {
          upsertEnvVar(path, spelling, "1");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(EnvWriteError);
        expect((caught as Error).message).toContain(spelling);
        expect((caught as Error).message).toContain("set by CrewHaus");
        expect(read(path)).toBe(before);

        const absent = envPath();
        expect(() => upsertEnvVar(absent, spelling, "")).toThrow(EnvWriteError);
        expect(existsSync(absent)).toBe(false);
      });
    }
  }

  test("such a line can still be commented out", () => {
    const path = envPath();
    writeFileSync(path, "GREETING=hi\nCREWHAUS_HOME_JOB_OWNER=1\n");
    const result = unsetEnvVar(path, "CREWHAUS_HOME_JOB_OWNER");
    expect(result.how).toBe("commented");
    expect(read(path)).toBe("GREETING=hi\n# CREWHAUS_HOME_JOB_OWNER=\n");
    expect(parseEnvText(read(path))["CREWHAUS_HOME_JOB_OWNER"]).toBeUndefined();
  });

  test("a name that only resembles one is written as usual", () => {
    const path = envPath();
    upsertEnvVar(path, "CREWHAUS_HOME_JOBS", "1");
    upsertEnvVar(path, "MY_CREWHAUS_LEASE_REF", "x");
    expect(parseEnvText(read(path))).toEqual({
      CREWHAUS_HOME_JOBS: "1",
      MY_CREWHAUS_LEASE_REF: "x",
    });
  });
});
