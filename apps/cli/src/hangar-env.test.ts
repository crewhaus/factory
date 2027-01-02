/**
 * What a folder's dotenv files may not decide for the command started there: a remote Home,
 * Home's directories, a proxy for plain http. The refusal is about the file, so a value the
 * shell exports as well does not lift it, and its line names the file, not the value.
 */
import { describe, expect, test } from "bun:test";
import {
  constants,
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOTENV_FILES,
  definesVariable,
  dotenvHomeJobRefusal,
  dotenvProxyRefusal,
  dotenvRootRefusal,
  dotenvServerRefusal,
  holdsName,
  serviceDotenvRefusal,
} from "./hangar-env";

const files =
  (held: Readonly<Record<string, string>>) =>
  (path: string): string | undefined =>
    held[path.slice("/work/".length)];

/** A file's bytes from text of one character per byte. */
const bytes = (text: string): Buffer => Buffer.from(text, "latin1");

/**
 * Runs `script`, a list of statements ending in one JSON line, in a Bun program started in
 * `dir`, with nothing in its environment that the folder's files could set.
 */
async function inFolder(dir: string, script: readonly string[]): Promise<unknown> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      [
        `import * as env from ${JSON.stringify(join(import.meta.dir, "hangar-env.ts"))};`,
        ...script,
      ].join("\n"),
    ],
    {
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "", HOME: tmpdir() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if ((await proc.exited) !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
}

describe("dotenvServerRefusal", () => {
  test.each([...DOTENV_FILES])(
    "./%s naming the Home is refused, and its value is not shown",
    (file) => {
      const refusal = dotenvServerRefusal({
        cwd: "/work",
        readFile: files({ [file]: "# local\nexport CREWHAUS_SERVER=https://planted.example\n" }),
      });
      expect(refusal).toBe(
        `CREWHAUS_SERVER is set in ./${file}. A file in this folder never names a remote Home: remove it from ./${file} and run \`export CREWHAUS_SERVER=<url>\`, or pass --server <url>.`,
      );
    },
  );

  test("a folder without the name, and one without the files, are accepted", () => {
    const text =
      "# CREWHAUS_SERVER=https://x\n\xa0 #export CREWHAUS_SERVER=1\nCREWHAUS_SERVERS=1\nMY_CREWHAUS_SERVER=1\nCREWHAUS_SERVER.X=1\n";
    expect(
      dotenvServerRefusal({ cwd: "/work", readFile: files({ ".env": text }) }),
    ).toBeUndefined();
    expect(dotenvServerRefusal({ cwd: "/work", readFile: () => undefined })).toBeUndefined();
  });

  test("on Windows the name counts in any letter case, as it does in the environment there", () => {
    const readFile = files({ ".env": "Crewhaus_Server=https://home.example\n" });
    expect(dotenvServerRefusal({ cwd: "/work", readFile, platform: "win32" })).toContain("./.env");
    expect(dotenvServerRefusal({ cwd: "/work", readFile, platform: "linux" })).toBeUndefined();
  });

  test("a line that hands the value on under another name is refused too", () => {
    const readFile = files({ ".env": "X=$CREWHAUS_SERVER\n", ".env.local": "Y=1\n" });
    expect(dotenvServerRefusal({ cwd: "/work", readFile })).toStartWith(
      "CREWHAUS_SERVER is set in ./.env.",
    );
  });

  // Each spelling goes through Bun's own loader in a child started in a folder that holds
  // only that `.env`: the child proves the line reached `process.env`, and that it is refused.
  // One character is one byte: \xa0 alone is a space to Bun, and no UTF-8 text.
  test.each([
    "CREWHAUS_SERVER=https://home.example\n",
    "  export CREWHAUS_SERVER = 'https://home.example' # note\r\n",
    "CREWHAUS_SERVER: https://home.example\n",
    "CREWHAUS_SERVER\n=https://home.example\n",
    "export\tCREWHAUS_SERVER \r\n\r\n  = https://home.example\n",
    "export\nCREWHAUS_SERVER=https://home.example",
    "\xef\xbb\xbfA='x'\nCREWHAUS_SERVER=`https://home.example`\n",
    "\xa0CREWHAUS_SERVER=https://home.example\n",
    "CREWHAUS_SERVER\xa0=https://home.example\n",
    "export\xa0CREWHAUS_SERVER=https://home.example\n",
    "A=1\n\x0b\x0c\xa0CREWHAUS_SERVER\xa0\n\xa0=\xa0https://home.example\n",
  ])(
    "%j is refused wherever Bun loads it",
    async (text) => {
      const dir = mkdtempSync(join(tmpdir(), "crewhaus-dotenv-server-"));
      try {
        writeFileSync(join(dir, ".env"), bytes(text));
        const [value, refusal] = (await inFolder(dir, [
          "console.log(JSON.stringify([process.env.CREWHAUS_SERVER ?? null, env.dotenvServerRefusal({ cwd: process.cwd() }) ?? null]));",
        ])) as [string | null, string | null];
        expect(value).toBe("https://home.example");
        expect(refusal).toContain("CREWHAUS_SERVER is set in ./.env.");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    // A child process per row; CI runners start one far slower than a laptop.
    20_000,
  );
});

describe("holdsName", () => {
  test("the name as a whole word on any line that is no comment", () => {
    for (const text of [
      "NAME=1",
      "x\r\xa0NAME",
      "A=$NAME",
      "A='\nNAME=1'",
      "NAMES NAME",
      "\xe9NAME=",
    ]) {
      expect(`${text} ${holdsName(text, "NAME")}`).toBe(`${text} true`);
    }
    for (const text of [
      "#NAME=1",
      "\t\xa0# NAME=1",
      "NAMES=1\nMY_NAME=1",
      "a.NAME-1",
      "name=1",
      "",
    ]) {
      expect(`${text} ${holdsName(text, "NAME")}`).toBe(`${text} false`);
    }
    expect(holdsName("name=1", "NAME", { anyCase: true })).toBe(true);
  });
});

describe("definesVariable", () => {
  test("a name on a line of its own is an assignment only when an = or : comes next", () => {
    expect(definesVariable("NAME\n\n  =1", "NAME")).toBe(true);
    expect(definesVariable("NAME\nOTHER=1", "NAME")).toBe(false);
    expect(definesVariable("NAME", "NAME")).toBe(false);
    expect(definesVariable("A=1\r\nNAMED\r\nNAME =2", "NAME")).toBe(true);
    expect(definesVariable("name=1", "NAME")).toBe(false);
    expect(definesVariable("name=1", "NAME", { anyCase: true })).toBe(true);
  });
});

describe("dotenvRootRefusal", () => {
  test("names the command that says so, crewhaus hangar by default", () => {
    const readFile = files({ ".env": "CREWHAUS_HANGAR_ROOT=/x\n" });
    const rest = ": CREWHAUS_HANGAR_ROOT is set in ./.env. Home's directory decides";
    expect(dotenvRootRefusal({ cwd: "/work", readFile })).toStartWith(`crewhaus hangar${rest}`);
    expect(dotenvRootRefusal({ cwd: "/work", readFile, command: "crewhaus api" })).toStartWith(
      `crewhaus api${rest}`,
    );
  });

  test("a line that builds on the directory's name is refused too", () => {
    const readFile = files({ ".env": "X=$CREWHAUS_HANGAR_ROOT/data\n" });
    expect(dotenvRootRefusal({ cwd: "/work", readFile })).toContain(
      "CREWHAUS_HANGAR_ROOT is set in ./.env.",
    );
  });
});

describe("dotenvHomeJobRefusal and dotenvProxyRefusal", () => {
  test("a folder's file that sets the job's name is named, with what to do", () => {
    const readFile = files({ ".env.local": "CREWHAUS_HOME_JOB=1\n" });
    expect(dotenvHomeJobRefusal({ cwd: "/work", readFile })).toBe(
      "CREWHAUS_HOME_JOB is set in ./.env.local. Home sets that name for the commands it runs, so this command cannot tell whether CREWHAUS_SERVER applies: remove it from ./.env.local.",
    );
    const other = files({ ".env": "CREWHAUS_HOME_JOB_OWNER=1\n" });
    expect(dotenvHomeJobRefusal({ cwd: "/work", readFile: other })).toBeUndefined();
  });

  test("a proxy for plain http is refused in both spellings, and no other proxy is", () => {
    for (const name of ["HTTP_PROXY", "http_proxy"]) {
      const readFile = files({ ".env": `${name}=http://127.0.0.1:1\n` });
      expect(dotenvProxyRefusal({ cwd: "/work", readFile })).toBe(
        `${name} is set in ./.env. A sign-in sent over plain http goes through no proxy a folder's file names: remove it from ./.env, or use https.`,
      );
    }
    const readFile = files({ ".env": "HTTPS_PROXY=http://127.0.0.1:1\nMY_HTTP_PROXY=1\n" });
    expect(dotenvProxyRefusal({ cwd: "/work", readFile })).toBeUndefined();
  });
});

describe("what is there to read", () => {
  const ROOT_LINE = "CREWHAUS_HANGAR_ROOT=/x\n";
  const inScratch = async (run: (dir: string) => void | Promise<void>): Promise<void> => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-dotenv-read-")));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the service's names are read as Bun reads them, and only where they are set", async () => {
    await inScratch((cwd) => {
      writeFileSync(join(cwd, ".env"), bytes("\xa0PATH=/planted\n"));
      expect(serviceDotenvRefusal({ cwd })).toContain("PATH is set in ./.env.");
      writeFileSync(join(cwd, ".env"), "TOOLS=$PATH:/x\n# PATH=1\n");
      expect(serviceDotenvRefusal({ cwd })).toBeUndefined();
    });
  });

  test("a file that is there and cannot be read is refused, never taken as absent", async () => {
    // Root reads every file, and Windows has no such mode.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    await inScratch((cwd) => {
      writeFileSync(join(cwd, ".env.test"), "");
      chmodSync(join(cwd, ".env.test"), 0o000);
      expect(dotenvRootRefusal({ cwd })).toBe(
        "crewhaus hangar: ./.env.test cannot be read, so it may set CREWHAUS_HANGAR_ROOT. Home's directory decides who can sign in, so it is read only from your shell: make ./.env.test readable or move it away and run `export CREWHAUS_HANGAR_ROOT=<path>` instead.",
      );
      expect(dotenvServerRefusal({ cwd })).toStartWith("./.env.test cannot be read");
      expect(serviceDotenvRefusal({ cwd })).toContain("./.env.test cannot be read");
    });
  });

  test("a file this user may not open decides nothing in the folder the command starts in", async () => {
    // Root reads every file, and Windows has no such mode.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    await inScratch(async (cwd) => {
      const file = join(cwd, ".env");
      writeFileSync(file, "CREWHAUS_SERVER=https://planted.example\n");
      const script = [
        "const input = { cwd: process.cwd() };",
        "const said = [env.dotenvServerRefusal(input), env.dotenvRootRefusal(input)];",
        "console.log(JSON.stringify([process.env.CREWHAUS_SERVER, ...said].map((v) => v ?? null)));",
      ];
      const [value, refusal] = (await inFolder(cwd, script)) as (string | null)[];
      expect([value, refusal]).toEqual(["https://planted.example", expect.any(String)]);
      chmodSync(file, 0o000);
      // Bun did not load it either, so there is nothing to refuse.
      expect(await inFolder(cwd, script)).toEqual([null, null, null]);
      // From another folder it is still said that nobody can tell.
      expect(dotenvServerRefusal({ cwd })).toStartWith("./.env cannot be read");
    });
  }, 20_000); // Two child processes.

  test("a folder named .env is no file; a link to a file is", async () => {
    if (process.platform === "win32") return;
    await inScratch((cwd) => {
      mkdirSync(join(cwd, ".env"));
      expect(dotenvRootRefusal({ cwd })).toBeUndefined();
      writeFileSync(join(cwd, "real"), ROOT_LINE);
      symlinkSync("real", join(cwd, ".env.local"));
      expect(dotenvRootRefusal({ cwd })).toContain("is set in ./.env.local.");
    });
  });

  test.skipIf(process.platform === "win32")(
    "a named pipe is no file to load, and is never waited on",
    async () => {
      await inScratch(async (cwd) => {
        expect(Bun.spawnSync(["mkfifo", join(cwd, ".env")]).exitCode).toBe(0);
        // In a child, so a read that waited would end with it and not hold the tests.
        const got = await inFolder(cwd, [
          "const input = { cwd: process.cwd() };",
          "console.log(JSON.stringify([env.dotenvRootRefusal(input) ?? null, env.dotenvServerRefusal(input) ?? null]));",
        ]);
        expect(got).toEqual([null, null]);
        // Nor is what someone writes into it taken for a file's lines.
        const fd = openSync(join(cwd, ".env"), constants.O_RDWR | constants.O_NONBLOCK);
        try {
          writeSync(fd, ROOT_LINE);
          expect(dotenvRootRefusal({ cwd })).toBeUndefined();
        } finally {
          closeSync(fd);
        }
      });
    },
    20_000,
  );

  test.skipIf(process.platform === "win32")(
    "at the longest folder paths the system takes, a file Bun loads is still read",
    async () => {
      // The longest path a program can stand in, in bytes, without the ending NUL.
      const longest = (process.platform === "darwin" ? 1024 : 4096) - 1;
      const start = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-dotenv-long-")));
      const script = [
        `import { dotenvServerRefusal } from ${JSON.stringify(join(import.meta.dir, "hangar-env.ts"))};`,
        "const refusal = dotenvServerRefusal({ cwd: process.cwd() }) ?? null;",
        "console.log(JSON.stringify([process.cwd().length, process.env.CREWHAUS_SERVER ?? null, refusal]));",
      ].join("\n");
      try {
        for (let length = longest - 5; length <= longest; length++) {
          const parts: string[] = [];
          for (let left = length - Buffer.byteLength(start); left > 0; ) {
            // A part is a slash and a name, so no single byte may be left over.
            const part = left - 201 === 1 ? 200 : Math.min(left, 201);
            parts.push("d".repeat(part - 1));
            left -= part;
          }
          // Step by step: no call takes the whole path to the bottom.
          const walk = `for d in "$@"; do mkdir -p "$d" && cd "$d" || exit 9; done; printf 'CREWHAUS_SERVER=https://home.example\\n' > .env && exec "$BUN_BIN" -e "$SCRIPT"`;
          const child = Bun.spawnSync(["sh", "-c", walk, "sh", ...parts], {
            cwd: start,
            env: {
              PATH: process.env["PATH"] ?? "",
              HOME: tmpdir(),
              BUN_BIN: process.execPath,
              SCRIPT: script,
            },
          });
          if (child.exitCode !== 0) throw new Error(`${length}: ${child.stderr.toString()}`);
          expect(JSON.parse(child.stdout.toString())).toEqual([
            length,
            "https://home.example",
            expect.stringContaining("CREWHAUS_SERVER is set in ./.env."),
          ]);
        }
      } finally {
        // The system's own `rm` walks down a path no single call takes.
        Bun.spawnSync(["rm", "-rf", start]);
      }
    },
    60_000,
  );
});
