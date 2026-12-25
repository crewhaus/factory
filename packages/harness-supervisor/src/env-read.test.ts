/**
 * A harness's env and spec files are read only when they are regular files within a size
 * cap, and a read never waits. Each named-pipe case runs in a child process with a
 * deadline: a call that waited would be killed there and fail its test. No process ever
 * writes to the pipes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PREFLIGHT_SPEC_MAX_BYTES, envChainItems } from "@crewhaus/preflight";
import { _setRegularFileHooksForTest } from "@crewhaus/tool-safety/regular-file";
import { SPEC_NOT_ACTIVE_MESSAGE } from "./active-build";
import { collectBuildFiles } from "./build-inputs";
import { envNameSource } from "./env-file";
import {
  ENV_FILE_MAX_BYTES,
  type RegularFileRead,
  readEnvFileText,
  readRegularFile,
  readSpecText,
} from "./env-read";
import {
  SHARED_ENV_BYTES_MAX,
  SHARED_ENV_FILES_MAX,
  buildSpawnEnv,
  loadEnvChain,
  loaderKeysInEnvFiles,
} from "./spawn-contracts";
import { activateBuildForTest } from "./testkit";
import { createLogPump, replayNewestRunEvents } from "./trace-pump";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chsup-env-read-")));
  roots.push(dir);
  return dir;
}

function put(dir: string, rel: string, text: string): string {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A regular file of exactly `size` bytes: `head`, then NULs. */
function sized(path: string, head: string, size: number): void {
  writeFileSync(path, head);
  truncateSync(path, size);
}

function fifo(path: string): string {
  const made = Bun.spawnSync({ cmd: ["mkfifo", path], env: { ...process.env } });
  expect(made.exitCode).toBe(0);
  return path;
}

/** Run `body` in a child with a deadline and parse the one JSON line it prints. */
function inChild(imports: Readonly<Record<string, readonly string[]>>, body: string): unknown {
  const script = join(tempDir(), "probe.ts");
  const lines = Object.entries(imports).map(
    ([file, names]) =>
      `import { ${names.join(", ")} } from ${JSON.stringify(join(import.meta.dir, file))};`,
  );
  writeFileSync(script, `${lines.join("\n")}\n${body}\n`);
  const child = Bun.spawnSync({
    cmd: [process.execPath, script],
    env: { ...process.env },
    timeout: 10_000,
  });
  expect({ exit: child.exitCode, err: child.stderr.toString() }).toEqual({ exit: 0, err: "" });
  return JSON.parse(child.stdout.toString().trim());
}

const why = (read: RegularFileRead): string =>
  read.kind === "unreadable" ? read.why : `${read.kind}`;

describe("readRegularFile", () => {
  test("answers the bytes and the text, up to exactly the cap, and why otherwise", () => {
    const dir = tempDir();
    const path = put(dir, "a", "héllo");
    const read = readRegularFile(path, 6);
    expect(read.kind === "read" && [read.text, read.bytes.length]).toEqual(["héllo", 6]);
    expect(why(readRegularFile(path, 5))).toBe("too-large");
    expect(why(readRegularFile(dir, 5))).toMatch(/^(directory|error)$/); // Windows refuses the open
    expect(why(readRegularFile(join(dir, "none"), 5))).toBe("absent");
    expect(why(readRegularFile(join(path, "below-a-file"), 5))).toBe("absent");
  });

  test.skipIf(process.platform === "win32")(
    "a dangling link is absent; a link to a file is read",
    () => {
      const dir = tempDir();
      symlinkSync(join(dir, "none"), join(dir, "dangling"));
      expect(why(readRegularFile(join(dir, "dangling"), 5))).toBe("absent");
      symlinkSync(put(dir, "real", "x"), join(dir, "link"));
      expect(readRegularFile(join(dir, "link"), 5)).toMatchObject({ kind: "read", text: "x" });
    },
  );

  test("an env file is read at 1 MiB and not one byte past it", () => {
    const path = join(tempDir(), ".env");
    expect(ENV_FILE_MAX_BYTES).toBe(1024 * 1024);
    sized(path, "A=1\n", ENV_FILE_MAX_BYTES);
    expect(why(readEnvFileText(path))).toBe("read");
    sized(path, "A=1\n", ENV_FILE_MAX_BYTES + 1);
    expect(why(readEnvFileText(path))).toBe("too-large");
  });

  test("a spec is read up to preflight's cap, and an empty one is empty text", () => {
    const path = put(tempDir(), "crewhaus.yaml", "");
    expect(readSpecText(path)).toBe("");
    sized(path, "name: a\n", PREFLIGHT_SPEC_MAX_BYTES);
    expect(readSpecText(path)?.startsWith("name: a\n")).toBe(true);
    sized(path, "name: a\n", PREFLIGHT_SPEC_MAX_BYTES + 1);
    expect(readSpecText(path)).toBeUndefined();
  }, 20_000); // reads a 16 MiB file
});

describe("the env chain reads regular files within the cap", () => {
  test("a file past the cap or a directory is a ref that is not present, and supplies nothing", () => {
    const dir = tempDir();
    sized(join(dir, ".env"), "BIG=1\n", ENV_FILE_MAX_BYTES + 1);
    mkdirSync(join(dir, ".env.local"));
    const chain = loadEnvChain(dir, { sharedFiles: [], nodeEnv: "production" });
    expect(chain.vars).toEqual({});
    expect(chain.files).toEqual([]);
    expect(chain.refs.map((r) => [r.declaredAs, r.present])).toEqual([
      [".env", false],
      [".env.local", false],
    ]);
    expect(envNameSource(dir, "BIG", {})).toBeUndefined();
  });

  test("a file of exactly the cap is read", () => {
    const dir = tempDir();
    sized(join(dir, ".env"), "BIG=1\n", ENV_FILE_MAX_BYTES);
    const chain = loadEnvChain(dir, { sharedFiles: [] });
    expect(chain.vars["BIG"]).toBe("1");
    expect(chain.files).toEqual([".env"]);
  });

  test("a shared file outside the harness is read, and a missing one is reported", () => {
    const fleet = tempDir();
    const dir = join(fleet, "h");
    put(fleet, "shared.env", "SHARED=yes\n");
    put(dir, ".env", "OWN=yes\n");
    const chain = loadEnvChain(dir, { sharedFiles: ["../shared.env", "../none.env"] });
    expect(chain.vars).toEqual({ SHARED: "yes", OWN: "yes" });
    expect(chain.refs.map((r) => [r.declaredAs, r.present])).toEqual([
      ["../shared.env", true],
      ["../none.env", false],
      [".env", true],
    ]);
  });

  test.skipIf(process.platform === "win32")("a .env that links to the fleet's file is read", () => {
    const fleet = tempDir();
    const dir = join(fleet, "h");
    mkdirSync(dir);
    put(fleet, ".env", "LINKED=yes\n");
    symlinkSync("../.env", join(dir, ".env"));
    expect(loadEnvChain(dir, { sharedFiles: [] }).vars).toEqual({ LINKED: "yes" });
    expect(envNameSource(dir, "LINKED", {})).toEqual({ file: join(fleet, ".env") });
  });

  test("a byte-order mark stays part of the text it leads", () => {
    const dir = tempDir();
    const path = put(dir, ".env", "\uFEFFFIRST=1\nSECOND=2\n");
    const read = readEnvFileText(path);
    expect(read.kind === "read" && read.text.charCodeAt(0)).toBe(0xfeff);
    expect(loadEnvChain(dir, { sharedFiles: [] }).vars["SECOND"]).toBe("2");
  });
});

describe("the shared files of a chain are bounded together", () => {
  const present = (chain: ReturnType<typeof loadEnvChain>): boolean[] =>
    chain.refs.map((ref) => ref.present);

  test("one file listed many times is read, and counted, once, and the order still decides", () => {
    const dir = tempDir();
    sized(join(dir, "big.env"), "WHO=big\nBIG=1\n", ENV_FILE_MAX_BYTES);
    put(dir, "small.env", "WHO=small\n");
    const copies = Array.from({ length: 8 }, () => "big.env");
    const last = loadEnvChain(dir, { sharedFiles: ["small.env", ...copies] });
    expect(present(last)).toEqual(Array(9).fill(true));
    expect(last.files).toEqual(["small.env", ...copies]);
    expect(last.vars).toEqual({ WHO: "big", BIG: "1" });
    // The copies count once, so a file listed after them is read too.
    const after = loadEnvChain(dir, { sharedFiles: [...copies, "small.env"] });
    expect(present(after)).toEqual(Array(9).fill(true));
    expect(after.vars).toEqual({ WHO: "small", BIG: "1" });
    const before = loadEnvChain(dir, { sharedFiles: ["big.env", "small.env"] });
    expect(before.vars).toEqual({ WHO: "small", BIG: "1" });
    const again = loadEnvChain(dir, { sharedFiles: ["big.env", "small.env", "big.env"] });
    expect(again.vars).toEqual({ WHO: "big", BIG: "1" });
  }, 20_000); // reads 1 MiB files

  test("a file that would take the shared files past their size is not read; a smaller one and the harness's own are", () => {
    const dir = tempDir();
    const full = SHARED_ENV_BYTES_MAX / ENV_FILE_MAX_BYTES;
    const names = Array.from({ length: full - 1 }, (_, i) => `s${i}.env`);
    for (const [i, name] of names.entries()) {
      sized(join(dir, name), `S${i}=1\n`, ENV_FILE_MAX_BYTES);
    }
    const small = put(dir, "small.env", "SMALL=1\n");
    sized(join(dir, "over.env"), "OVER=1\n", ENV_FILE_MAX_BYTES);
    put(dir, ".env", "OWN=1\n");
    const chain = loadEnvChain(dir, {
      sharedFiles: [...names, small, "over.env", "small.env"],
    });
    expect(Object.keys(chain.vars).sort()).toEqual(["OWN", "S0", "S1", "S2", "SMALL"]);
    expect(chain.refs.map((ref) => [ref.present, ref.pastLimit === true])).toEqual([
      ...names.map(() => [true, false]),
      [true, false],
      [false, true],
      [true, false],
      [true, false],
    ]);
  }, 20_000); // reads 1 MiB files

  test("entries past the number a chain reads are refs that are not present, and preflight says so once", () => {
    const dir = tempDir();
    const names = Array.from({ length: SHARED_ENV_FILES_MAX + 5 }, (_, i) => `n${i}.env`);
    for (const [i, name] of names.entries()) put(dir, name, `N${i}=1\n`);
    const chain = loadEnvChain(dir, { sharedFiles: names });
    expect(Object.keys(chain.vars)).toHaveLength(SHARED_ENV_FILES_MAX);
    expect(chain.vars[`N${SHARED_ENV_FILES_MAX}`]).toBeUndefined();
    expect(chain.refs.map((ref) => ref.declaredAs)).toEqual(names);
    expect(present(chain)).toEqual(names.map((_, i) => i < SHARED_ENV_FILES_MAX));
    const warned = envChainItems(chain.refs).filter((item) => item.level === "warn");
    expect(warned.map((item) => item.id)).toEqual(["env.shared-past-limit"]);
    expect(warned[0]?.message).toContain('"n32.env", "n33.env", "n34.env" and 2 more');
    expect(warned[0]?.remediation).toContain(`first ${SHARED_ENV_FILES_MAX} entries`);
    expect(warned[0]?.remediation).toContain(`${SHARED_ENV_BYTES_MAX / (1024 * 1024)} MiB`);
  });

  test("a harness's own file that is also listed as shared keeps its place in the order", () => {
    const dir = tempDir();
    put(dir, ".env", "WHO=own\nNODE_ENV=test\n");
    put(dir, ".env.test", "MODE=test\n");
    put(dir, "other.env", "WHO=other\n");
    const chain = loadEnvChain(dir, { sharedFiles: [".env", "other.env"] });
    expect(chain.vars).toEqual({ WHO: "own", NODE_ENV: "test", MODE: "test" });
    expect(chain.files).toEqual([".env", "other.env", ".env", ".env.test"]);
  });
});

describe("a loader setting while an env file can't be read", () => {
  const processEnv = {
    NODE_OPTIONS: "--max-old-space-size=4096",
    LD_PRELOAD: "/opt/lib.so",
    PATH: "/usr/bin",
    ORDINARY: "kept",
  };

  for (const where of ["harness", "manager"] as const) {
    test(`an env file past the cap in the ${where}'s directory: every loader setting but PATH is left out`, () => {
      const harnessRoot = tempDir();
      const managerCwd = tempDir();
      sized(
        join(where === "harness" ? harnessRoot : managerCwd, ".env"),
        "A=1\n",
        ENV_FILE_MAX_BYTES + 1,
      );
      const spawn = buildSpawnEnv({ harnessRoot, managerCwd, processEnv, platform: "linux" });
      expect([...spawn.dropped].sort()).toEqual(["LD_PRELOAD", "NODE_OPTIONS"]);
      expect(spawn.env["NODE_OPTIONS"]).toBeUndefined();
      expect(spawn.env["LD_PRELOAD"]).toBeUndefined();
      expect(spawn.env["PATH"]).toBe("/usr/bin");
      expect(spawn.env["ORDINARY"]).toBe("kept");
    });
  }

  test("on Windows the same holds for every spelling", () => {
    const harnessRoot = tempDir();
    sized(join(harnessRoot, ".env.test"), "A=1\n", ENV_FILE_MAX_BYTES + 1);
    const spawn = buildSpawnEnv({
      harnessRoot,
      managerCwd: tempDir(),
      processEnv: { node_options: "--x", Path: "C:\\bin", ordinary: "kept" },
      platform: "win32",
    });
    expect(spawn.dropped).toEqual(["node_options"]);
    expect(spawn.env["node_options"]).toBeUndefined();
    expect(spawn.env["Path"]).toBe("C:\\bin");
    expect(spawn.env["ordinary"]).toBe("kept");
  });

  test("a directory at an env file's name counts the same", () => {
    const harnessRoot = tempDir();
    mkdirSync(join(harnessRoot, ".env"));
    expect(loaderKeysInEnvFiles([harnessRoot]).unread).toBe(true);
    const spawn = buildSpawnEnv({ harnessRoot, managerCwd: tempDir(), processEnv });
    expect(spawn.dropped).toContain("NODE_OPTIONS");
  });

  test("with no env file, the manager's loader settings pass through", () => {
    const spawn = buildSpawnEnv({
      harnessRoot: tempDir(),
      managerCwd: tempDir(),
      processEnv,
      platform: "linux",
    });
    expect(spawn.dropped).toEqual([]);
    expect(spawn.env).toMatchObject(processEnv);
  });
});

describe.skipIf(process.platform === "win32")("a named pipe at a file a harness names", () => {
  test("env files: each chain read answers, and the refs are not present", () => {
    const fleet = tempDir();
    const dir = join(fleet, "h");
    const shared = join(fleet, "shared.env");
    put(
      dir,
      ".crewhaus/settings.json",
      JSON.stringify({ manager: { envFiles: ["../shared.env"] } }),
    );
    for (const path of [join(dir, ".env"), join(dir, ".env.local"), shared]) fifo(path);
    const answer = inChild(
      {
        "spawn-contracts.ts": ["buildSpawnEnv", "loadEnvChain", "loaderKeysInEnvFiles"],
        "env-file.ts": ["envNameSource", "mergedSpawnEnv"],
      },
      [
        `const dir = ${JSON.stringify(dir)};`,
        `const managerCwd = ${JSON.stringify(tempDir())};`,
        "const chain = loadEnvChain(dir);",
        "const spawn = buildSpawnEnv({ harnessRoot: dir, managerCwd, processEnv: { NODE_OPTIONS: '--x' } });",
        "const merged = mergedSpawnEnv({}, dir);",
        "console.log(JSON.stringify({",
        "  refs: chain.refs.map((r) => [r.declaredAs, r.present]),",
        "  files: [chain.files, spawn.envFiles, merged.envFiles],",
        "  dropped: spawn.dropped,",
        "  source: envNameSource(dir, 'ANY', {}) === undefined,",
        "  unread: loaderKeysInEnvFiles([dir]).unread,",
        "}));",
      ].join("\n"),
    );
    expect(answer).toEqual({
      refs: [
        ["../shared.env", false],
        [".env", false],
        [".env.local", false],
      ],
      files: [[], [], []],
      dropped: ["NODE_OPTIONS"],
      source: true,
      unread: true,
    });
  }, 20_000); // a child process, bounded by its own deadline

  test("the loader-setting check answers for a name outside the chain", () => {
    const dir = tempDir();
    fifo(join(dir, ".env.test"));
    expect(
      inChild(
        { "spawn-contracts.ts": ["loaderKeysInEnvFiles"] },
        `console.log(JSON.stringify(loaderKeysInEnvFiles([${JSON.stringify(dir)}]).unread));`,
      ),
    ).toBe(true);
  }, 20_000); // a child process, bounded by its own deadline

  test("the spec: the bundle's freshness is unknown, a compile forecast answers, and an automatic start is refused", () => {
    const dir = tempDir();
    put(dir, "dist/agent.ts", "// bundle\n");
    activateBuildForTest(dir, "dist/agent.ts", { specHash: `sha256:${"b".repeat(64)}` });
    const spec = fifo(join(dir, "crewhaus.yaml"));
    expect(
      inChild(
        {
          "prepare.ts": ["bundleStaleness", "forecastCompile"],
          "start-decision.ts": ["automaticSpecRefusal"],
        },
        `const fresh = bundleStaleness(${JSON.stringify(dir)}, "cli");
         const forecast = forecastCompile({ harnessDir: ${JSON.stringify(dir)}, target: "cli" }, "auto");
         const refusal = automaticSpecRefusal(${JSON.stringify(dir)}, ${JSON.stringify(spec)});
         console.log(JSON.stringify({ state: fresh.state, label: fresh.label, forecast, refusal }));`,
      ),
    ).toEqual({
      state: "unknown",
      label: "crewhaus.yaml is unreadable",
      forecast: { compileMayRun: false, activeOnly: true },
      refusal: SPEC_NOT_ACTIVE_MESSAGE,
    });
  }, 20_000); // a child process, bounded by its own deadline

  test("the spec: a person's start of a launch that runs it spawns, with no deployment stamped", () => {
    const dir = tempDir();
    activateBuildForTest(dir, "dist/agent.ts");
    fifo(join(dir, "crewhaus.yaml"));
    expect(
      inChild(
        {
          "supervisor.ts": ["createHarnessSupervisor"],
          "spawn-contracts.ts": ["buildSpawnPlan"],
          "testkit.ts": ["createFakeClock", "createFakeProcessOps"],
        },
        `const dir = ${JSON.stringify(dir)};
         const clock = createFakeClock();
         const ops = createFakeProcessOps({ now: clock.now });
         const supervisor = createHarnessSupervisor({
           harnessDir: dir, target: "cli", ops, clock, managerVersion: "test",
           gate: async () => ({ allowed: true, report: { ok: true, items: [], blocking: [] }, refused: [], unforceable: [], acknowledged: [] }),
           plan: () => buildSpawnPlan({ harnessDir: dir, target: "cli", processEnv: {}, crewhausBin: "/bin/crewhaus" }),
         });
         const started = await supervisor.start();
         const env = ops.last()?.request.env ?? {};
         console.log(JSON.stringify({
           ok: started.ok,
           ran: ops.last()?.request.argv.includes("run"),
           stamped: Object.keys(env).filter((name) => name.includes("DEPLOYMENT")),
         }));
         process.exit(0);`,
      ),
    ).toEqual({ ok: true, ran: true, stamped: [] });
  }, 20_000); // a child process, bounded by its own deadline

  test("the root manifest: a root entry is no bundle compile wrote", () => {
    const dir = tempDir();
    put(dir, "agent.ts", "// mine\n");
    fifo(join(dir, "package.json"));
    expect(
      inChild(
        { "spawn-contracts.ts": ["resolveBundle"] },
        `console.log(JSON.stringify(resolveBundle(${JSON.stringify(dir)}, "cli") === undefined));`,
      ),
    ).toBe(true);
  }, 20_000); // a child process, bounded by its own deadline
});

/**
 * A record looked at first and opened after may be swapped in between. The hook makes that
 * swap at the open, in this process: a reader that opened another way would answer the
 * regular file's text and fail here.
 */
describe.skipIf(process.platform === "win32")("a file swapped for a named pipe at the open", () => {
  afterEach(() => _setRegularFileHooksForTest({}));
  const swapAt = (path: string): void =>
    _setRegularFileHooksForTest({
      beforeOpen: (opened) => {
        if (opened !== path) return;
        rmSync(path);
        fifo(path);
      },
    });

  test("a build file is recorded as no file", () => {
    const dir = tempDir();
    put(dir, "dist/agent.ts", "// bundle\n");
    const extra = put(dir, "dist/extra.ts", "// more\n");
    const shaOf = (): unknown => {
      const files = collectBuildFiles(dir, { entry: "dist/agent.ts" });
      return Array.isArray(files) && files.find((f) => f.path === "dist/extra.ts")?.sha256;
    };
    expect(shaOf()).toMatch(/^[0-9a-f]{64}$|^sha256:/);
    swapAt(extra);
    expect(shaOf() ?? null).toBeNull();
  });

  test("a run's log: the pump answers an error, and writes nothing from it", () => {
    const dir = tempDir();
    const log = put(dir, "run.log", "hello\n");
    const pump = createLogPump({
      logFile: log,
      eventsFile: join(dir, "events.jsonl"),
      cursorFile: join(dir, "cursor.json"),
    });
    swapAt(log);
    expect(() => pump.pumpOnce()).toThrow("not a regular file");
    expect(pump.cursor().logOffset).toBe(0);
  });
});

test("a run's events: a replay reads the newest whole lines, and says older ones were left out", () => {
  const line = (n: number): string => `${JSON.stringify({ kind: "turn_started", n })}\n`;
  const path = put(tempDir(), "events.jsonl", `${line(1)}${line(2)}${line(3)}`);
  expect(replayNewestRunEvents(path)).toMatchObject({
    events: [{ n: 1 }, { n: 2 }, { n: 3 }],
    truncated: false,
  });
  const newest = replayNewestRunEvents(path, line(3).length * 2 + 3);
  expect(newest).toMatchObject({ events: [{ n: 2 }, { n: 3 }], truncated: true });
});
