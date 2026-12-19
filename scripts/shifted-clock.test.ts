/**
 * The clock moved forward: the preload that moves it, the guard that runs the packages with
 * dated records under it, and the workflow that runs the guard. These tests also pass with
 * the clock already moved, so a shift and a date they make start from the clock they see.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ARTIFACTS,
  PACKAGES,
  WITHOUT_TESTS,
  checkPackage,
  errorsOutsideTests,
} from "./shifted-clock";

const ROOT = dirname(import.meta.dir);
const PRELOAD = join(ROOT, "scripts", "shifted-clock-preload.ts");
const DAY_MS = 86_400_000;

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "shifted-clock-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function script(name: string, text: string): string {
  const file = join(scratch, name);
  writeFileSync(file, text);
  return file;
}

/** This environment without a clock of its own, so a test says exactly what it passes. */
function plainEnv(): Record<string, string | undefined> {
  const { SHIFT_DAYS: _shift, BUN_OPTIONS: _options, ...rest } = process.env;
  return rest;
}

// `performance` stays on the real clock, so the difference is the shift. Whole days, so the
// time a process takes to start never shows.
const SHIFT_OF = `Math.round((Date.now() - performance.timeOrigin - performance.now()) / ${DAY_MS})`;

describe("the preload", () => {
  const run = (file: string, env: Record<string, string>, args: string[] = []) => {
    // An outer preload adds itself to this environment too; the same file loads once.
    const out = Bun.spawnSync([process.execPath, ...args, file], {
      cwd: scratch,
      env: { ...plainEnv(), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: out.exitCode, out: out.stdout.toString(), err: out.stderr.toString() };
  };
  const options = `--preload=${PRELOAD}`;

  test("moves now and nothing else", () => {
    const file = script(
      "now.ts",
      `class Later extends Date {}
       const at = (ms: number) => Math.round((ms - performance.timeOrigin - performance.now()) / ${DAY_MS});
       console.log(JSON.stringify({
         now: at(Date.now()), made: at(new Date().getTime()), text: at(Date.parse(Date())),
         sub: at(new Later().getTime()), isSub: new Later() instanceof Later,
         epoch: new Date(0).toISOString(), parsed: Date.parse("2020-01-01T00:00:00Z"),
         utc: Date.UTC(2020, 0, 1), isDate: new Date() instanceof Date,
         same: new Date().constructor === Date, name: Date.name, length: Date.length,
       }));`,
    );
    const got = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options });
    expect(got.err).toBe("");
    expect(JSON.parse(got.out)).toEqual({
      now: 45,
      made: 45,
      text: 45,
      sub: 45,
      isSub: true,
      epoch: "1970-01-01T00:00:00.000Z",
      parsed: 1_577_836_800_000,
      utc: 1_577_836_800_000,
      isDate: true,
      same: true,
      name: "Date",
      length: 7,
    });
  }, 20_000); // starts a Bun process

  test("moves a file's times through fs.promises, read and set, and not through the sync calls", () => {
    const file = script(
      "files.ts",
      `import { statSync, writeFileSync } from "node:fs";
       import { lstat, lutimes, stat, utimes } from "node:fs/promises";
       const path = import.meta.path + ".txt";
       writeFileSync(path, "");
       const days = (ms: number) => Math.round((ms - Date.now()) / ${DAY_MS});
       const big = await stat(path, { bigint: true });
       const out: Record<string, unknown> = {
         sync: days(statSync(path).mtimeMs),
         big: [days(Number(big.mtimeMs)), days(Number(big.mtimeNs / 1_000_000n)), days(big.mtime.getTime())],
       };
       const read = await stat(path);
       for (const t of ["atime", "mtime", "ctime", "birthtime"] as const)
         out[t] = [days(read[\`\${t}Ms\`]), days(read[t].getTime())];
       const old = Date.now() - 31 * ${DAY_MS};
       const set = [new Date(old), old / 1000, String(old / 1000)];
       out.utimes = [];
       for (const t of set) { await utimes(path, t, t); (out.utimes as number[]).push(days((await lstat(path)).mtimeMs)); }
       await utimes(path, new Date(), new Date());
       await lutimes(path, new Date(old), new Date(old));
       out.lutimes = days((await lstat(path)).mtimeMs);
       out.missing = await stat(path + ".no").catch((e) => e.code);
       console.log(JSON.stringify(out));`,
    );
    const got = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options });
    expect(got.err).toBe("");
    expect(JSON.parse(got.out)).toEqual({
      sync: -45,
      atime: [0, 0],
      mtime: [0, 0],
      ctime: [0, 0],
      birthtime: [0, 0],
      big: [0, 0, 0],
      utimes: [-31, -31, -31],
      lutimes: -31,
      missing: "ENOENT",
    });
  }, 20_000); // starts a Bun process

  // Starts sixteen Bun processes, one after another.
  test("every child runs at the same shift, whatever environment it is given", () => {
    const child = script("child.ts", `console.log(${SHIFT_OF});`);
    const file = script(
      "parent.ts",
      `import cp, { execFile, execFileSync, execSync, fork, spawnSync } from "node:child_process";
       import { promisify } from "node:util";
       const bun = process.execPath;
       const child = ${JSON.stringify(child)};
       const own = { PATH: process.env["PATH"] };
       const read = async (p: { stdout: ReadableStream }) => (await new Response(p.stdout).text()).trim();
       const text = (b: unknown) => String(b).trim();
       const viaCallback = (...options: object[]) => new Promise((done) =>
         (execFile as Function)(bun, [child], ...options, (_e: unknown, out: string) => done(text(out))));
       const viaFork = (o: object) => new Promise((done) => {
         const p = fork(child, [], { ...o, silent: true });
         let out = "";
         p.stdout?.on("data", (d) => { out += d; });
         p.on("close", () => done(out.trim()));
       });
       console.log(JSON.stringify({
         spawn: await read(Bun.spawn([bun, child])),
         spawnOwn: await read(Bun.spawn([bun, child], { env: own })),
         spawnObject: await read(Bun.spawn({ cmd: [bun, child], env: own })),
         spawnSync: text(Bun.spawnSync([bun, child], { env: own }).stdout),
         shell: text(await Bun.$\`\${bun} \${child}\`.text()),
         node: text(spawnSync(bun, [child]).stdout),
         nodeOwn: text(spawnSync(bun, [child], { env: own }).stdout),
         nodeDefault: text(cp.spawnSync(bun, [child], { env: own }).stdout),
         execSync: text(execSync(bun + " " + child, { env: own })),
         execFileSync: text(execFileSync(bun, [child], { env: own })),
         callback: await viaCallback(),
         callbackOwn: await viaCallback({ env: own }),
         promised: text((await promisify(execFile)(bun, [child], { env: own })).stdout),
         fork: await viaFork({ env: own }),
         decided: text(Bun.spawnSync([bun, child], { env: { ...own, SHIFT_DAYS: "3" } }).stdout),
       }));`,
    );
    const everyWay = {
      spawn: "45",
      spawnOwn: "45",
      spawnObject: "45",
      spawnSync: "45",
      shell: "45",
      node: "45",
      nodeOwn: "45",
      nodeDefault: "45",
      execSync: "45",
      execFileSync: "45",
      callback: "45",
      callbackOwn: "45",
      promised: "45",
      fork: "45",
      decided: "3",
    };
    const viaEnvironment = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options });
    expect(viaEnvironment.err).toBe("");
    expect(JSON.parse(viaEnvironment.out)).toEqual(everyWay);
  }, 60_000);

  test("loaded from the command line alone, it still reaches the children", () => {
    const child = script("only-child.ts", `console.log(${SHIFT_OF});`);
    const file = script(
      "only-parent.ts",
      `console.log(Bun.spawnSync([process.execPath, ${JSON.stringify(child)}]).stdout.toString().trim());`,
    );
    const got = run(file, { SHIFT_DAYS: "45" }, [options]);
    expect(got.err).toBe("");
    expect(got.out.trim()).toBe("45");
  }, 20_000); // two Bun processes, one inside the other

  test("loaded twice it moves the clock once, and keeps the other words of BUN_OPTIONS", () => {
    const file = script(
      "twice.ts",
      `console.log(${SHIFT_OF}); console.log(Bun.spawnSync([process.execPath, "-e", "console.log(process.env.BUN_OPTIONS)"], { env: { BUN_OPTIONS: "--smol" } }).stdout.toString().trim());`,
    );
    const got = run(file, { SHIFT_DAYS: "45", BUN_OPTIONS: options }, [options]);
    expect(got.err).toBe("");
    expect(got.out.trim().split("\n")).toEqual(["45", `--smol ${options}`]);
  }, 20_000); // two Bun processes, one inside the other

  test.each(["abc", "", " ", "Infinity", "1e99"])(
    "refuses SHIFT_DAYS=%p",
    (shift) => {
      const got = run(script("refused.ts", `console.log("ran");`), {
        SHIFT_DAYS: shift,
        BUN_OPTIONS: options,
      });
      expect(got.err).toContain(
        `SHIFT_DAYS must be a number of days, not ${JSON.stringify(shift)}`,
      );
      expect(got.out).toBe("");
      expect(got.code).not.toBe(0);
    },
    20_000,
  ); // starts a Bun process
});

describe("the guard", () => {
  /** The shift this very process runs at. */
  const outer = Number(process.env["SHIFT_DAYS"] ?? "0");
  const YESTERDAY = new Date(Date.now() - DAY_MS).toISOString();
  const STORE = join(ROOT, "packages", "session-store", "src", "index.ts");

  let made = 0;
  function pkg(files: Record<string, string>): string {
    const dir = join(scratch, `pkg-${++made}`);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "made", private: true }));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "src", name), text);
    return dir;
  }
  const check = (dir: string, days: number, artifacts: { file: string; test: string }[] = []) =>
    checkPackage(dir, outer + days, { artifacts, output: "ignore" });

  /** A test that parks an approval at a literal date and has `read` list the store. */
  const parked = (name: string, read: string) => `
    import { expect, test } from "bun:test";
    import { mkdtempSync, rmSync } from "node:fs";
    import { join } from "node:path";
    import { createPendingApprovalStore } from ${JSON.stringify(STORE)};
    test(${JSON.stringify(name)}, async () => {
      const rootDir = mkdtempSync(join(import.meta.dir, "store-"));
      try {
        await createPendingApprovalStore({ rootDir, now: () => new Date("${YESTERDAY}") }).persist({
          id: "appr_" + "a".repeat(16), toolName: "SendMessage", inputHash: "b".repeat(64),
          input: {}, runId: "run_" + "c".repeat(16), sessionId: "sess_" + "d".repeat(16),
          surface: "daemon", createdAt: "${YESTERDAY}",
        } as never);
        ${read}
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    }, 20_000);`;

  // Each test below starts several `bun test` runs, one after another.
  test("names a test whose approval was parked at a fixed date", async () => {
    const dir = pkg({
      "parked.test.ts": parked(
        "lists what is waiting",
        "expect(await createPendingApprovalStore({ rootDir }).list()).toHaveLength(1);",
      ),
    });
    expect(await check(dir, 0)).toEqual([]);
    expect(await check(dir, 45)).toEqual(["src/parked.test.ts: lists what is waiting: failed"]);
  }, 60_000);

  test("names it too when a process with its own environment reads the approval", async () => {
    const reader = `import { createPendingApprovalStore } from ${JSON.stringify(STORE)};
      console.log((await createPendingApprovalStore({ rootDir: process.argv[2] }).list()).length);`;
    const dir = pkg({
      "reader.ts": reader,
      "spawned.test.ts": parked(
        "a process lists what is waiting",
        `const out = Bun.spawnSync([process.execPath, join(import.meta.dir, "reader.ts"), rootDir], {
           env: { PATH: process.env["PATH"] ?? "" },
         });
         expect(out.stdout.toString().trim()).toBe("1");`,
      ),
    });
    expect(await check(dir, 0)).toEqual([]);
    expect(await check(dir, 45)).toEqual([
      "src/spawned.test.ts: a process lists what is waiting: failed",
    ]);
  }, 60_000);

  const FAILS = `import { describe, expect, test } from "bun:test";
    describe("a <lock>", () => {
      describe("held & live", () => { test('is "kept"', () => { expect(1).toBe(2); }); });
    });`;
  const listed = { file: "src/lock.test.ts", test: 'a <lock> > held & live > is "kept"' };

  test("holds the list of artifacts to exactly what failed", async () => {
    const fails = pkg({ "lock.test.ts": FAILS });
    expect(await check(fails, 0, [listed])).toEqual([]);

    const fixed = pkg({ "lock.test.ts": FAILS.replace("toBe(2)", "toBe(1)") });
    expect(await check(fixed, 0, [listed])).toEqual([
      'src/lock.test.ts: a <lock> > held & live > is "kept": is a listed artifact and did not fail',
    ]);

    const another = pkg({
      "lock.test.ts": FAILS,
      "other.test.ts": `import { test } from "bun:test"; test("another", () => { throw new Error("no"); });`,
    });
    expect(await check(another, 0, [listed])).toEqual(["src/other.test.ts: another: failed"]);

    // Bun names this file by its whole path, from the folder above the package by
    // "pkg-n/src/lock.test.ts", and from its own folder by "lock.test.ts".
    for (const folder of [ROOT, scratch, "src"]) {
      const moves = pkg({
        "lock.test.ts": FAILS.replace(
          "expect(1)",
          `process.chdir(${JSON.stringify(folder)}); expect(1)`,
        ),
      });
      expect(await check(moves, 0, [listed])).toEqual([]);
    }

    const twice = pkg({
      "each.test.ts": `import { expect, test } from "bun:test";
        test.each([1, 2])("case %s", (n) => { expect(n).toBe(0); });`,
    });
    expect(await check(twice, 0, [{ file: "src/each.test.ts", test: "case %s" }])).toEqual([
      "src/each.test.ts: case %s: failed 2 times, listed 1",
    ]);
  }, 60_000);

  test("a run that did not test everything is never a pass", async () => {
    const PASSES = `import { test } from "bun:test"; test("fine", () => {});`;
    const broken = `import "./missing"; ${PASSES}`;
    const notLoaded =
      "src/broken.test.ts: is not in the report, so it did not load or registered no test";
    const oneError = "errors outside any test: 1 (see the log)";
    expect(await check(pkg({ "ok.test.ts": PASSES, "broken.test.ts": broken }), 0)).toEqual([
      notLoaded,
      oneError,
    ]);
    const beside = pkg({ "lock.test.ts": FAILS, "broken.test.ts": broken });
    expect(await check(beside, 0, [listed])).toEqual([notLoaded, oneError]);
    const died = pkg({
      "ok.test.ts": PASSES,
      "quits.test.ts": `import { test } from "bun:test"; test("quits", () => { process.exit(0); });`,
    });
    expect(await check(died, 0)).toEqual(["no test reported a result (exit code 0)"]);
    expect(await check(pkg({}), 0)).toEqual(["no test reported a result (exit code 1)"]);

    const silent = pkg({ "ok.test.ts": PASSES, "silent.test.ts": "export {};" });
    expect(
      await checkPackage(silent, outer, {
        withoutTests: [{ file: "src/silent.test.ts" }, { file: "src/ok.test.ts" }],
        output: "ignore",
      }),
    ).toEqual(["src/ok.test.ts: is listed as without tests and is not"]);
  }, 60_000);

  test("a describe that throws once its date has passed is an error, also beside an artifact", async () => {
    // Bun's report names neither the describe nor its test, only the file's other test.
    const dated = (how: string) => `import { describe, test } from "bun:test";
      test("fine", () => {});
      describe("dated", ${how}() => {
        if (Date.now() > ${Date.now() + 10 * DAY_MS}) throw new Error("expired");
        test("never runs", () => {});
      });`;
    const dir = pkg({
      "lock.test.ts": FAILS,
      "dated.test.ts": dated(""),
      "later.test.ts": dated("async "),
    });
    expect(await check(dir, 0, [listed])).toEqual([]);
    expect(await check(dir, 45, [listed])).toEqual(["errors outside any test: 2 (see the log)"]);
  }, 60_000);

  test("a count of errors that cannot be found is not a count of none", () => {
    const count = (errors: string) =>
      ` 2 pass\n 1 fail\n${errors} 3 expect() calls\nRan 3 tests across 2 files. [9ms]\n`;
    expect(errorsOutsideTests(count(""))).toEqual([]);
    expect(errorsOutsideTests(count(" 12 errors\n"))).toEqual([
      "errors outside any test: 12 (see the log)",
    ]);
    // As bun colours it.
    expect(errorsOutsideTests(count(" \x1b[0m\x1b[31m1 error\x1b[0m\n"))).toEqual([
      "errors outside any test: 1 (see the log)",
    ]);
    for (const printed of ["", count("").replace("pass", "passed"), count("").replace("Ran", "")]) {
      expect(errorsOutsideTests(printed)).toEqual(["bun's closing count of errors was not found"]);
    }
  });

  test("what a test prints is not the count, and a process it leaves running holds nothing up", async () => {
    const dir = pkg({
      "lock.test.ts": FAILS,
      "left.test.ts": `import { test } from "bun:test";
        test("leaves a process", () => {
          console.error(" 1 pass\\n 7 errors\\nRan 1 test across 1 file.");
          const left = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 120_000)"], {
            stdio: ["ignore", "ignore", "inherit"],
          });
          left.unref();
          require("node:fs").writeFileSync(import.meta.dir + "/pid", String(left.pid));
        });`,
    });
    try {
      expect(await check(dir, 0, [listed])).toEqual([]);
      // Still running, so it was not its end that let the check finish.
      const pid = Number(readFileSync(join(dir, "src", "pid"), "utf8"));
      expect(process.kill(pid, "SIGKILL")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("every exception names a test file of a package it runs, and no hook", () => {
    for (const row of [...ARTIFACTS, ...WITHOUT_TESTS]) {
      expect(PACKAGES as readonly string[]).toContain(row.package);
      expect(readFileSync(join(ROOT, row.package, row.file), "utf8")).not.toBe("");
      expect(row.why).not.toBe("");
    }
    expect(ARTIFACTS.filter((row) => /\(unnamed\)$/.test(row.test))).toEqual([]);
  });
});

describe("the workflow", () => {
  type Excuse = { if?: string; "continue-on-error"?: unknown };
  type Job = Excuse & {
    uses?: string;
    "timeout-minutes"?: number;
    steps?: (Excuse & { run?: string })[];
  };
  const workflow = (name: string) =>
    Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", name), "utf8")) as {
      on: { schedule?: { cron: string }[]; pull_request?: { paths?: string[] } };
      jobs: Record<string, Job>;
    };

  test("runs the guard every week, bounded, and no step may fail quietly", () => {
    const { on, jobs } = workflow("shifted-clock.yml");
    expect(on.schedule?.map((s) => s.cron)).toEqual(["47 6 * * 1"]);
    expect(Object.keys(jobs)).toEqual(["shifted-clock"]);
    const job = jobs["shifted-clock"] as Job;
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    expect(job.if).toBe(
      "${{ github.event_name != 'schedule' || github.repository == 'crewhaus/factory' }}",
    );
    expect(job.steps?.at(-1)?.run).toBe("bun scripts/shifted-clock.ts 45");
    expect([job, ...(job.steps ?? [])].filter((part) => "continue-on-error" in part)).toEqual([]);
    expect((job.steps ?? []).filter((step) => step.if !== undefined)).toEqual([]);
  });

  test("holds no pull request that does not touch it, and no release", () => {
    expect(workflow("shifted-clock.yml").on.pull_request?.paths).toEqual([
      ".github/workflows/shifted-clock.yml",
      "scripts/shifted-clock*",
    ]);
    const reused = ["release.yml", "ci.yml"].flatMap((name) =>
      Object.values(workflow(name).jobs).flatMap((job) => (job.uses ? [job.uses] : [])),
    );
    expect(reused.length).toBeGreaterThan(0);
    expect(reused.filter((uses) => uses.includes("shifted-clock"))).toEqual([]);
  });
});
